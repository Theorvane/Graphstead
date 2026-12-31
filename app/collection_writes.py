"""Collection/item write composition with note storage, upload ledger and policy stamps."""
import json
import uuid

from fastapi import HTTPException

from . import collection_store, cover_store, property_store, store, workspace_api
from .application import collection_commands as commands
from .application import cover_commands
from .domain import cover_rules
from .domain import collection_rules as rules
from .domain.titles import title_ok
from .infra.storage import db
from .workspace_api import identifier, mutation
from .workspace_migration import POLICY_LOCK


def _commit_linked_pages(scope, pages, apply, operation):
    uploads = []
    commit_attempted = False
    try:
        for page in pages:
            _client, page['key'] = store.upload_note_object(
                page['note_id'], 1, page['body'], ledger=uploads
            )
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            scope.authenticate(c)
            result = apply(c)
            scope.stamp(c)
            commit_attempted = True
        return result
    except BaseException:
        if commit_attempted:
            store.log_ambiguous_commit(operation)
        else:
            store.cleanup_note_objects(uploads)
        raise


def _draft_nonce(body):
    if 'draft_nonce' not in body:
        return None
    value = body.get('draft_nonce')
    if not isinstance(value, str) or len(value) != 36:
        raise ValueError('Invalid draft_nonce')
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        raise ValueError('Invalid draft_nonce') from None
    if str(parsed) != value:
        raise ValueError('Invalid draft_nonce')
    return value


def _promote_for_write(c, scope, *, wid, target_kind, target_id, collection_id,
                       value, allowed_targets=None, draft_nonce=None, current_cover=None):
    if not cover_rules.is_cover_handle(value):
        return value, None
    bound, event = cover_store.promote_cover(
        c, scope, workspace_id=wid, target_kind=target_kind, target_id=target_id,
        collection_id=collection_id, value=value, allowed_targets=allowed_targets,
        draft_nonce=draft_nonce, current_cover=current_cover,
    )
    return bound, event


def _copy_cover(c, scope, wid, value, *, extra_note_id=None):
    if cover_rules.is_cover_handle(value):
        return cover_store.verify_copyable(c, scope, wid, value, extra_note_id=extra_note_id)
    return value


def _validate_incoming_views(raw_views, local_props, canonical_props, lang):
    """Validate incoming views against the resulting canonical workspace catalog."""
    try:
        return rules.validate_views(raw_views, canonical_props, lang)
    except ValueError as exc:
        if str(exc) != 'Unknown select option':
            raise
        # Preserve request-local validation errors when the request schema itself
        # excludes the value; only canonical catalog conflicts map to the 409.
        try:
            rules.validate_views(raw_views, local_props, lang)
        except ValueError:
            raise exc from None
        raise HTTPException(409, 'option_remap_required') from None


def _collection_response(c, scope, rec, lang='ko'):
    canonical = property_store.canonical_properties(
        c, str(rec['workspace_id']), rec['properties'] if isinstance(rec['properties'], list) else [])
    copy = dict(rec)
    copy['properties'] = canonical
    readable = collection_store.readable_note_ids(scope, c) if scope is not None else set()
    count, documents = collection_store.count_visible(
        c, str(rec['id']), str(rec['workspace_id']), readable)
    return rules.format_collection(copy, count, documents, lang)


def create_collection(scope, body, lang=None):
    if not isinstance(body, dict):
        raise ValueError('Invalid collection payload')
    payload = dict(body)
    if lang is None:
        lang = payload.get('lang', 'ko')
    if lang not in ('ko', 'en'):
        raise ValueError('Invalid lang')
    rules.reject_nul(payload)
    allowed = {
        'name', 'icon', 'description', 'template', 'properties', 'views',
        'default_view_id', 'seed_samples', 'create_documents', 'lang',
    }
    if set(payload.keys()) - allowed:
        raise ValueError('Unknown collection field')
    name = rules.collection_name(payload.get('name', ''))
    template_key = payload['template'] if 'template' in payload else 'blank'
    tpl = rules.template_for(lang, template_key)
    icon = rules.strict_icon(payload.get('icon') if payload.get('icon') is not None else tpl['icon'], 'icon')
    description = rules.collection_description(payload.get('description', ''))
    properties = rules.validate_properties(payload.get('properties', tpl['properties']))
    seed = payload.get('seed_samples', False)
    if type(seed) is not bool:
        raise ValueError('seed_samples must be a boolean')
    create_documents = payload.get('create_documents', True)
    if type(create_documents) is not bool:
        raise ValueError('create_documents must be a boolean')
    fallback_kind = tpl['default_view_kind']
    stored_views = []
    default_view_id = None
    has_views = 'views' in payload
    raw_views = payload.get('views') if has_views else None
    if has_views:
        stored_views = rules.validate_views(raw_views, properties, lang)
        if stored_views:
            if 'default_view_id' in payload and payload.get('default_view_id') is not None:
                candidate = payload.get('default_view_id')
                ids = [v['id'] for v in stored_views]
                if not isinstance(candidate, str) or candidate not in ids:
                    raise ValueError('Invalid default_view_id')
                default_view_id = candidate
            else:
                default_view_id = next(
                    (v['id'] for v in stored_views if v['kind'] == fallback_kind), stored_views[0]['id'])
            chosen = next(v for v in stored_views if v['id'] == default_view_id)
            fallback_kind = chosen['kind'] if chosen['kind'] in rules.VIEW_TYPES else 'table'
        else:
            if payload.get('default_view_id') is not None:
                raise ValueError('Invalid default_view_id')
    elif payload.get('default_view_id') is not None:
        raise ValueError('Invalid default_view_id')

    seed_task_tags = False
    if seed and template_key == 'tasks':
        tags_prop = next(
            (p for p in properties if isinstance(p, dict) and p.get('id') == 'tags'), None)
        if isinstance(tags_prop, dict) and tags_prop.get('type') == 'multi_select':
            allowed_tags = {
                o.get('value') for o in (tags_prop.get('options') or [])
                if isinstance(o, dict) and isinstance(o.get('value'), str)
            }
            seed_task_tags = True
            for sample in tpl.get('sample_items', []):
                sample_values = sample.get('values', {})
                if not isinstance(sample_values, dict) or 'tags' not in sample_values:
                    continue
                raw_tags = sample_values.get('tags')
                if not isinstance(raw_tags, list) or any(
                    not isinstance(tag, str) or (allowed_tags and tag not in allowed_tags)
                    for tag in raw_tags
                ):
                    seed_task_tags = False
                    break

    did = str(uuid.uuid4())
    wid = scope.principal.workspace_id
    sample_items = tpl.get('sample_items', []) if seed else []
    prepared = []
    for sample in sample_items:
        sample_values = sample.get('values', {})
        if (template_key == 'tasks' and not seed_task_tags
                and isinstance(sample_values, dict) and 'tags' in sample_values):
            sample_values = {key: value for key, value in sample_values.items() if key != 'tags'}
        vals = rules.validate_item_values(sample_values, properties)
        title = title_ok(sample['title'])
        prepared.append({
            'item_id': str(uuid.uuid4()),
            'note_id': str(uuid.uuid4()) if create_documents else None,
            'title': title,
            'body': rules.summary_body(name, rules.visible_values(vals, properties), properties) if create_documents else None,
            'icon': sample.get('icon', ''),
            'cover': sample.get('cover', ''),
            'vals': vals,
        })

    def _canonical_views(c, *, lock):
        if not has_views:
            return None
        canonical_props = property_store.canonical_write_properties(
            c, wid, properties, lock=lock)
        return _validate_incoming_views(raw_views, properties, canonical_props, lang)

    def _preflight(c):
        scope.authenticate(c)
        scope.can_create(c)
        property_store.validate_catalog_option_order_color(c, wid, properties)
        property_store.property_definition_compat(c, wid, properties)
        for prop in properties:
            if isinstance(prop, dict) and isinstance(prop.get('id'), str):
                if not property_store.definition_exists(c, wid, prop['id']):
                    property_store.assert_fresh_property_allowed(c, wid, prop['id'])
        if has_views:
            _canonical_views(c, lock=False)

    def _insert_collection(c):
        insert_views = stored_views if not has_views else _canonical_views(c, lock=True)
        rec = c.execute(
            """INSERT INTO collections(id,workspace_id,name,icon,description,properties,
                                       fallback_view_kind,views,default_view_id,created_by)
               VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s) RETURNING *""",
            (did, wid, name, icon, description, json.dumps(properties, ensure_ascii=False),
             fallback_kind, json.dumps(insert_views, ensure_ascii=False), default_view_id,
             scope.principal.user_id),
        ).fetchone()
        property_store.sync_property_definitions(c, wid, properties, collection_id=did)
        return rec

    if create_documents and prepared:
        with db() as c:
            _preflight(c)
        pages = [
            {
                'note_id': item['note_id'],
                'title': item['title'],
                'body': item['body'],
                'icon': item['icon'],
                'cover': item['cover'],
            }
            for item in prepared
        ]

        def apply(c):
            scope.can_create(c)
            rec = _insert_collection(c)
            for idx, item in enumerate(prepared):
                store.commit_uploaded_note(
                    item['title'], item['body'], pages[idx]['key'],
                    connection=c, new_note_id=item['note_id'],
                    acquire_lock=False, stamp_scope=False, scope=scope,
                )
                if item.get('icon') or item.get('cover'):
                    property_store.apply_note_metadata(
                        c, wid, item['note_id'], item['icon'], item['cover'])
                c.execute(
                    """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                    (item['item_id'], did, wid, item['note_id'], item['title'],
                     item['icon'], item['cover'], idx),
                )
                if item['vals']:
                    property_store.upsert_note_properties(c, wid, item['note_id'], item['vals'])
            return rec

        rec = _commit_linked_pages(scope, pages, apply, 'policy_lock_create_collection')
        with db() as c:
            out = _collection_response(c, scope, rec, lang)
        return out

    with mutation(scope, False) as c:
        _preflight(c)
        rec = _insert_collection(c)
        for idx, item in enumerate(prepared):
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                (item['item_id'], did, wid, item['title'], item['icon'], item['cover'],
                 json.dumps(item['vals'], ensure_ascii=False), idx),
            )
        out = _collection_response(c, scope, rec, lang)
    return out


def _plan_collection_update(c, cid, wid, cur, body, lang, *, lock, writable_note_ids=None):
    old_props = property_store.canonical_properties(
        c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
    next_name = rules.collection_name(body['name']) if 'name' in body else cur['name']
    next_icon = rules.strict_icon(body['icon'], 'icon') if 'icon' in body else cur['icon']
    next_desc = rules.collection_description(body['description']) if 'description' in body else cur['description']
    if 'properties' in body:
        next_props = rules.validate_properties(body['properties'])
        property_store.validate_catalog_option_order_color(c, wid, next_props, lock=lock)
        canonical_props = property_store.canonical_write_properties(
            c, wid, next_props, lock=lock)
        transition = property_store.prepare_schema_transition(
            c, cid, wid, old_props, next_props, body.get('option_remaps'), lock=lock,
            writable_note_ids=writable_note_ids,
        )
    else:
        if 'option_remaps' in body:
            raise ValueError('option_remaps requires properties')
        next_props = old_props
        canonical_props = old_props
        transition = {'removed_ids': [], 'option_maps': {}, 'rewrite_rows': [], 'rewrite_notes': []}
    stored = cur.get('views') if isinstance(cur.get('views'), list) else []
    if stored:
        if 'properties' in body and 'views' not in body:
            try:
                rewritten = rules.rewrite_views_for_schema(
                    stored, old_props, canonical_props, transition['option_maps'])
            except ValueError as exc:
                code = str(exc)
                if code in ('view_dependency', 'option_remap_required'):
                    raise HTTPException(409, code) from None
                raise
        else:
            rewritten = stored
    else:
        rewritten = []
    try:
        views, default_view_id, fallback_kind = rules.resolve_views_for_write(
            cur, body, canonical_props, rewritten, lang)
    except ValueError as exc:
        if 'views' in body and str(exc) == 'Unknown select option':
            try:
                rules.validate_views(body.get('views'), next_props, lang)
            except ValueError:
                raise exc from None
            raise HTTPException(409, 'option_remap_required') from None
        raise
    return {
        'name': next_name,
        'icon': next_icon,
        'description': next_desc,
        'properties': next_props,
        'views': views,
        'default_view_id': default_view_id,
        'fallback_view_kind': fallback_kind,
        'rewrite_rows': transition['rewrite_rows'],
        'rewrite_notes': transition.get('rewrite_notes', []),
        'option_maps': transition['option_maps'],
        'old_properties': old_props,
        'requires_content_rev': bool(transition['rewrite_rows'] or transition.get('rewrite_notes')),
    }


def update_collection(scope, cid, body, lang=None):
    cid = identifier(cid)
    if not isinstance(body, dict):
        raise ValueError('Invalid collection update payload')
    rules.reject_nul(body)
    allowed = {
        'name', 'icon', 'description', 'properties', 'expected_properties',
        'expected_collection_rev', 'expected_content_rev', 'views', 'default_view_id',
        'option_remaps', 'lang',
    }
    if set(body.keys()) - allowed:
        raise ValueError('Unknown collection field')
    if lang is None:
        lang = body.get('lang', 'ko')
    if lang not in ('ko', 'en'):
        raise ValueError('Invalid lang')
    expected_rev = rules.require_rev(body, 'expected_collection_rev')
    if 'expected_content_rev' in body:
        rules.strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
    if 'properties' in body:
        if 'expected_content_rev' not in body:
            raise ValueError('expected_content_rev is required for schema edits')
        if 'expected_properties' not in body:
            raise ValueError('expected_properties is required for schema edits')
    wid = scope.principal.workspace_id

    with db() as c:
        scope.member(c)
        scope.can_create(c)
        cur = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        if not cur:
            raise HTTPException(404, 'Collection not found')
        canonical_current = property_store.canonical_properties(
            c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
        if 'expected_properties' in body and not rules.json_equal(body.get('expected_properties'), canonical_current):
            raise HTTPException(409, 'properties_changed')
        if int(cur['rev']) != expected_rev:
            raise HTTPException(409, 'collection_changed')
        if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
            raise HTTPException(409, 'content_changed')
        writable = {str(x) for x in scope.ids(c, 'write')}
        pre = _plan_collection_update(c, cid, wid, cur, body, lang, lock=False, writable_note_ids=writable)
        if pre['requires_content_rev'] and 'expected_content_rev' not in body:
            raise ValueError('expected_content_rev is required for schema rewrites')

    with mutation(scope, False) as c:
        scope.can_create(c)
        cur = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, wid),
        ).fetchone()
        if not cur:
            raise HTTPException(404, 'Collection not found')
        canonical_current = property_store.canonical_properties(
            c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
        if 'expected_properties' in body and not rules.json_equal(body.get('expected_properties'), canonical_current):
            raise HTTPException(409, 'properties_changed')
        if int(cur['rev']) != expected_rev:
            raise HTTPException(409, 'collection_changed')
        if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
            raise HTTPException(409, 'content_changed')
        writable = {str(x) for x in scope.ids(c, 'write')}
        plan = _plan_collection_update(c, cid, wid, cur, body, lang, lock=True, writable_note_ids=writable)
        if plan['requires_content_rev'] and 'expected_content_rev' not in body:
            raise ValueError('expected_content_rev is required for schema rewrites')
        for item in plan['rewrite_rows']:
            updated = c.execute(
                """UPDATE collection_items SET values=%s::jsonb, rev=rev+1, updated=now()
                   WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                (json.dumps(item['values'], ensure_ascii=False), item['id'], cid, wid, item['rev']),
            ).fetchone()
            if not updated:
                raise HTTPException(409, 'item_changed')
        affected_notes = []
        for item in plan['rewrite_notes']:
            updated = c.execute(
                """UPDATE note_properties SET properties=%s::jsonb, rev=rev+1, updated=now()
                   WHERE workspace_id=%s AND note_id=%s AND rev=%s RETURNING note_id""",
                (json.dumps(item['properties'], ensure_ascii=False), wid, item['note_id'], item['rev']),
            ).fetchone()
            if not updated:
                raise HTTPException(409, 'properties_changed')
            affected_notes.append(item['note_id'])
        if affected_notes:
            c.execute(
                """UPDATE collection_items SET rev=rev+1, updated=now()
                   WHERE collection_id=%s AND workspace_id=%s AND note_id=ANY(%s::uuid[])""",
                (cid, wid, affected_notes),
            )
            property_store.bump_linked_collection_content_revs_many(
                c, wid, affected_notes, exclude_collection_id=cid)
        increment = 1 if (plan['rewrite_rows'] or plan['rewrite_notes']) else 0
        rec = c.execute(
            """UPDATE collections
               SET name=%s, icon=%s, description=%s, properties=%s::jsonb,
                   fallback_view_kind=%s, views=%s::jsonb, default_view_id=%s,
                   rev=rev+1, content_rev=content_rev+%s, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING *""",
            (plan['name'], plan['icon'], plan['description'],
             json.dumps(plan['properties'], ensure_ascii=False),
             plan['fallback_view_kind'], json.dumps(plan['views'], ensure_ascii=False),
             plan['default_view_id'], increment, cid, wid, expected_rev),
        ).fetchone()
        if not rec:
            raise HTTPException(409, 'collection_changed')
        if 'properties' in body:
            property_store.sync_property_definitions(
                c, wid, plan['properties'], previous_props=plan['old_properties'], collection_id=cid)
        out = _collection_response(c, scope, rec, lang)
    return out


def delete_collection(scope, cid, body):
    cid = identifier(cid)
    if not isinstance(body, dict) or set(body.keys()) - {'expected_collection_rev', 'expected_content_rev'}:
        raise ValueError('Invalid collection delete payload')
    rules.reject_nul(body)
    expected_rev = rules.require_rev(body, 'expected_collection_rev')
    expected_content_rev = rules.require_rev(body, 'expected_content_rev')
    with mutation(scope, False) as c:
        scope.can_create(c)
        cur = c.execute(
            'SELECT rev, content_rev FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, scope.principal.workspace_id),
        ).fetchone()
        if not cur:
            raise HTTPException(404, 'Collection not found')
        if int(cur['rev']) != expected_rev:
            raise HTTPException(409, 'collection_changed')
        if int(cur['content_rev']) != expected_content_rev:
            raise HTTPException(409, 'content_changed')
        # Linked templates must invalidate before the collection row cascades
        # its join rows; only this explicit delete invalidates templates.
        c.execute(
            '''UPDATE note_templates t SET rev=t.rev+1, updated=now()
               WHERE t.workspace_id=%s AND EXISTS (
                 SELECT 1 FROM note_template_collections l
                  WHERE l.workspace_id=t.workspace_id AND l.template_id=t.id
                    AND l.collection_id=%s
               )''',
            (scope.principal.workspace_id, cid),
        )
        deleted = c.execute(
            'DELETE FROM collections WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id',
            (cid, scope.principal.workspace_id, expected_rev),
        ).fetchone()
        if not deleted:
            raise HTTPException(409, 'collection_changed')
    return {'ok': True}


def create_item(scope, cid, body):
    cid = identifier(cid)
    if not isinstance(body, dict):
        raise ValueError('Invalid item payload')
    rules.reject_nul(body)
    allowed = {'title', 'icon', 'cover', 'values', 'create_document', 'expected_collection_rev', 'draft_nonce'}
    if set(body.keys()) - allowed:
        raise ValueError('Unknown item field')
    expected_rev = rules.require_rev(body, 'expected_collection_rev')
    create_document = body.get('create_document', True)
    if type(create_document) is not bool:
        raise ValueError('create_document must be a boolean')
    icon = rules.strict_icon(body.get('icon', ''))
    cover = rules.strict_cover(body.get('cover', ''))
    draft_nonce = _draft_nonce(body)
    values = body.get('values', {})
    if not isinstance(values, dict):
        raise ValueError('Item values must be an object')
    wid = scope.principal.workspace_id

    if not create_document:
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (cid, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Collection not found')
            if int(drow['rev']) != expected_rev:
                raise HTTPException(409, 'collection_changed')
            props = property_store.canonical_properties(
                c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            vals = rules.validate_item_values(values, props)
            title = rules.item_title(body.get('title'), default='제목 없음')
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items '
                'WHERE collection_id=%s AND workspace_id=%s',
                (cid, wid),
            ).fetchone()
            rid = str(uuid.uuid4())
            events = []
            if cover_rules.is_cover_handle(cover):
                cover, event = _promote_for_write(
                    c, scope, wid=wid, target_kind='item', target_id=rid,
                    collection_id=cid, value=cover,
                    allowed_targets=[('item', rid, cid)], draft_nonce=draft_nonce,
                    current_cover='')
                if event:
                    events.append(event)
            rec = c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                (rid, cid, wid, title, icon, cover,
                 json.dumps(vals, ensure_ascii=False), int(pos_row['next_pos'])),
            ).fetchone()
            touched = c.execute(
                """UPDATE collections SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
                (cid, wid, expected_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'collection_changed')
            readable = collection_store.readable_note_ids(scope, c)
            eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
            out = rules.format_item(eff or rec, props, readable)
            result = {
                'item': out,
                'collection_rev': int(drow['rev']),
                'content_rev': int(touched['content_rev']),
            }
        # transaction committed; deliver any reporting event outside locks
        cover_commands.deliver_events_safely(events)
        return result

    if 'title' not in body:
        title = title_ok('제목 없음')
    else:
        if not isinstance(body.get('title'), str):
            raise ValueError('Invalid item title')
        title = title_ok(body.get('title'))
    with db() as c:
        scope.authenticate(c)
        scope.can_create(c)
        drow = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_rev:
            raise HTTPException(409, 'collection_changed')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        vals = rules.validate_item_values(values, props)
        summary_body = rules.summary_body(
            drow['name'], rules.visible_values(vals, props), props)
    note_id = str(uuid.uuid4())
    item_id = str(uuid.uuid4())
    events = []
    pages = [{
        'note_id': note_id,
        'title': title,
        'body': summary_body,
        'icon': icon,
        'cover': cover,
    }]

    def apply(c):
        scope.can_create(c)
        drow2 = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, wid),
        ).fetchone()
        if not drow2:
            raise HTTPException(404, 'Collection not found')
        if int(drow2['rev']) != expected_rev:
            raise HTTPException(409, 'collection_changed')
        props2 = property_store.canonical_properties(
            c, wid, drow2['properties'] if isinstance(drow2['properties'], list) else [])
        vals2 = rules.validate_item_values(values, props2)
        if rules.summary_body(drow2['name'], rules.visible_values(vals2, props2), props2) != summary_body:
            raise HTTPException(409, 'collection_changed')
        pos_row = c.execute(
            'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items '
            'WHERE collection_id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        bound_cover = cover
        if cover_rules.is_cover_handle(cover):
            bound_cover, event = _promote_for_write(
                c, scope, wid=wid, target_kind='note', target_id=note_id,
                collection_id=None, value=cover,
                allowed_targets=[('note', note_id, None), ('item', item_id, cid)],
                draft_nonce=draft_nonce, current_cover='')
            if event:
                events.append(event)
        store.commit_uploaded_note(
            title, summary_body, pages[0]['key'],
            connection=c, new_note_id=note_id, acquire_lock=False,
            stamp_scope=False, scope=scope,
        )
        norm_icon = rules.normalize_note_icon(icon)
        norm_cover = rules.normalize_note_cover(bound_cover)
        if norm_icon or norm_cover:
            property_store.apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
        c.execute(
            """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,icon,cover,values,position)
               VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
            (item_id, cid, wid, note_id, title, norm_icon, norm_cover, int(pos_row['next_pos'])),
        )
        property_store.upsert_note_properties(c, wid, note_id, vals2)
        touched = c.execute(
            """UPDATE collections SET content_rev=content_rev+1, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
            (cid, wid, expected_rev),
        ).fetchone()
        if not touched:
            raise HTTPException(409, 'collection_changed')
        readable = collection_store.readable_note_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, cid, item_id, readable)
        if not eff:
            raise HTTPException(409, 'collection_changed')
        return eff, props2, readable, int(drow2['rev']), int(touched['content_rev'])

    eff, props, readable, coll_rev, content_rev = _commit_linked_pages(
        scope, pages, apply, 'policy_lock_create_item')
    cover_commands.deliver_events_safely(events)
    return {
        'item': rules.format_item(eff, props, readable),
        'collection_rev': coll_rev,
        'content_rev': content_rev,
    }


def update_item(scope, cid, rid, body):
    cid = identifier(cid)
    rid = identifier(rid)
    if not isinstance(body, dict):
        raise ValueError('Invalid item update payload')
    rules.reject_nul(body)
    allowed = {
        'title', 'icon', 'cover', 'values', 'expected_collection_rev', 'expected_item_rev',
        'expected_content_rev', 'expected_note_rev', 'expected_properties_rev',
        'expected_icon', 'expected_cover', 'before_item_id',
    }
    if set(body.keys()) - allowed:
        raise ValueError('Unknown item field')
    expected_item_rev = rules.require_rev(body, 'expected_item_rev')
    expected_collection_rev = rules.require_rev(body, 'expected_collection_rev')
    if 'expected_content_rev' in body:
        rules.strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
    if 'expected_note_rev' in body:
        rules.strict_rev(body.get('expected_note_rev'), 'expected_note_rev')
    if 'expected_properties_rev' in body:
        rules.property_rev(body.get('expected_properties_rev'), 'expected_properties_rev')
    expected_icon_raw = rules.strict_icon(body.get('expected_icon'), 'expected_icon') if 'expected_icon' in body else None
    expected_cover_raw = rules.expected_cover_value(body.get('expected_cover')) if 'expected_cover' in body else None
    is_move = 'before_item_id' in body
    before_item_id = None
    if is_move:
        if 'expected_content_rev' not in body:
            raise ValueError('expected_content_rev is required for moves')
        if body.get('before_item_id') is not None:
            before_item_id = identifier(body.get('before_item_id'))
            if before_item_id == rid:
                raise ValueError('before_item_id cannot be the item itself')
    if 'values' in body and not isinstance(body.get('values'), dict):
        raise ValueError('Item values must be an object')
    if 'title' in body and not isinstance(body.get('title'), str):
        raise ValueError('Invalid item title')
    wid = scope.principal.workspace_id
    uploads = []
    commit_attempted = False

    def analyze(c, *, lock):
        coll_sql = 'SELECT * FROM collections WHERE id=%s AND workspace_id=%s'
        if lock:
            coll_sql += ' FOR UPDATE'
        drow = c.execute(coll_sql, (cid, wid)).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        if 'expected_content_rev' in body and int(drow['content_rev']) != body['expected_content_rev']:
            raise HTTPException(409, 'content_changed')
        readable = collection_store.readable_note_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        if int(eff['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        base = None
        lnote = None
        linked_nid = str(eff['note_id']) if eff['note_id'] else None
        editing = any(k in body for k in ('title', 'icon', 'cover', 'values'))
        if lock:
            base = c.execute(
                'SELECT * FROM collection_items WHERE id=%s AND collection_id=%s AND workspace_id=%s FOR UPDATE',
                (rid, cid, wid),
            ).fetchone()
            if not base:
                raise HTTPException(404, 'Item not found')
            if linked_nid:
                lnote = c.execute(
                    'SELECT id, title, body, icon, cover, rev FROM notes '
                    'WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                    (linked_nid, wid),
                ).fetchone()
                c.execute(
                    'SELECT rev FROM note_properties WHERE workspace_id=%s AND note_id=%s FOR UPDATE',
                    (wid, linked_nid),
                ).fetchone()
                eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
                if not eff:
                    raise HTTPException(404, 'Item not found')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        if linked_nid and editing:
            scope.require(linked_nid, 'write', c)
        if linked_nid and lnote is None:
            lnote = c.execute(
                'SELECT id, title, body, icon, cover, rev FROM notes '
                'WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (linked_nid, wid),
            ).fetchone()
        if linked_nid and not lnote:
            raise HTTPException(404, 'Item not found')
        if linked_nid and 'expected_note_rev' in body:
            if int(eff['note_rev']) != body['expected_note_rev']:
                raise HTTPException(409, 'note_changed')
        if linked_nid and 'expected_properties_rev' in body:
            if int(eff['properties_rev']) != body['expected_properties_rev']:
                raise HTTPException(409, 'properties_changed')
        if 'expected_icon' in body:
            current_icon = rules.normalize_note_icon(expected_icon_raw) if linked_nid else expected_icon_raw
            if current_icon != (eff['icon'] or ''):
                raise HTTPException(409, 'item_changed')
        if 'expected_cover' in body:
            current_cover = expected_cover_raw
            if current_cover != (eff['cover'] or ''):
                raise HTTPException(409, 'item_changed')
        next_pos = int(eff['position'])
        other_updates = []
        if is_move:
            visible = collection_store.visible_item_roster(c, cid, wid, readable)
            visible_ids = [str(r['id']) for r in visible]
            if before_item_id is not None and before_item_id not in visible_ids:
                raise HTTPException(404, 'Item not found')
            if lock:
                c.execute(
                    'SELECT id FROM collection_items WHERE collection_id=%s AND workspace_id=%s '
                    'ORDER BY position, created, id FOR UPDATE',
                    (cid, wid),
                ).fetchall()
            slots = [int(r['position']) for r in visible]
            new_order = [x for x in visible_ids if x != rid]
            if before_item_id is None:
                new_order.append(rid)
            else:
                new_order.insert(new_order.index(before_item_id), rid)
            pos_by_id = {x: slots[i] for i, x in enumerate(new_order)}
            next_pos = pos_by_id[rid]
            by_id = {str(r['id']): r for r in visible}
            for other in visible_ids:
                if other == rid:
                    continue
                new_pos = pos_by_id[other]
                old_pos = int(by_id[other]['position'])
                if new_pos != old_pos:
                    other_updates.append((new_pos, other, int(by_id[other]['rev'])))
        changes = None
        stored_values = None
        title_changed = icon_changed = cover_changed = False
        if linked_nid:
            next_title = title_ok(body['title']) if 'title' in body else lnote['title']
            next_icon = rules.normalize_note_icon(body['icon']) if 'icon' in body else (lnote['icon'] or '')
            next_cover = rules.strict_cover(body['cover']) if 'cover' in body else (lnote['cover'] or '')
            title_changed = 'title' in body and next_title != lnote['title']
            icon_changed = 'icon' in body and next_icon != (lnote['icon'] or '')
            cover_changed = 'cover' in body and next_cover != (lnote['cover'] or '')
            if 'title' in body:
                if 'expected_content_rev' not in body:
                    raise ValueError('expected_content_rev is required for rewrites')
                if 'expected_note_rev' not in body:
                    raise ValueError('expected_note_rev is required for linked title updates')
                if title_changed and c.execute(
                    'SELECT 1 FROM collaboration_documents WHERE note_id=%s', (linked_nid,)
                ).fetchone():
                    raise HTTPException(409, 'collaboration_required')
            if 'values' in body and 'expected_properties_rev' not in body:
                raise ValueError('expected_properties_rev is required for linked property updates')
            if 'icon' in body or 'cover' in body:
                has_meta_values = (
                    ('icon' not in body or 'expected_icon' in body)
                    and ('cover' not in body or 'expected_cover' in body)
                    and ('expected_icon' in body or 'expected_cover' in body)
                )
                has_meta_revs = 'expected_note_rev' in body and 'expected_content_rev' in body
                if not (has_meta_values or has_meta_revs):
                    raise ValueError(
                        'expected_icon/expected_cover or expected_note_rev with expected_content_rev is required for linked metadata updates')
            existing_values = eff['values'] if isinstance(eff['values'], dict) else {}
            if 'values' in body:
                changes = rules.validate_item_patch(body['values'], props, existing_values=existing_values)
            next_values = existing_values
        else:
            next_title = rules.item_title(body['title'], current=eff['title']) if 'title' in body else eff['title']
            next_icon = rules.strict_icon(body['icon']) if 'icon' in body else (eff['icon'] or '')
            next_cover = rules.strict_cover(body['cover']) if 'cover' in body else (eff['cover'] or '')
            cover_changed = 'cover' in body and next_cover != (eff['cover'] or '')
            next_values = dict(eff['values']) if isinstance(eff['values'], dict) else {}
            if 'values' in body:
                changes = rules.validate_item_patch(body['values'], props, existing_values=next_values)
                for k, v in changes.items():
                    if v is None:
                        next_values.pop(k, None)
                    else:
                        next_values[k] = v
            stored_values = next_values
        note_body = lnote['body'] if lnote else None
        snapshot = commands.effective_snapshot(eff, note_body)
        upload_info = None
        if linked_nid and title_changed and lnote:
            upload_info = {
                'note_id': linked_nid,
                'rev': int(lnote['rev']) + 1,
                'expected': int(lnote['rev']),
                'body': lnote['body'],
            }
        return {
            'drow': drow, 'readable': readable, 'eff': eff, 'props': props,
            'linked_nid': linked_nid, 'lnote': lnote, 'changes': changes,
            'stored_values': stored_values, 'title_changed': title_changed,
            'icon_changed': icon_changed, 'cover_changed': cover_changed,
            'next_title': next_title, 'next_icon': next_icon, 'next_cover': next_cover,
            'next_pos': next_pos, 'other_updates': other_updates,
            'snapshot': snapshot, 'upload_info': upload_info,
            'base_values': (base['values'] if base and isinstance(base['values'], dict) else {}),
        }

    events = []
    try:
        with db() as c:
            scope.authenticate(c)
            scope.can_create(c)
            pre = analyze(c, lock=False)
        if pre['upload_info'] is not None:
            info = pre['upload_info']
            _client, key = store.upload_note_object(
                info['note_id'], info['rev'], info['body'], ledger=uploads)
        result = None
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            c.execute("SELECT set_config('graphstead.skip_note_db_bump','on',true)")
            scope.authenticate(c)
            scope.can_create(c)
            cur = analyze(c, lock=True)
            if cur['snapshot'] != pre['snapshot'] or cur['upload_info'] != pre['upload_info']:
                raise HTTPException(409, 'item_changed')
            if cur['upload_info'] is not None and not uploads:
                raise HTTPException(503, 'Update unavailable')
            readable = cur['readable']
            linked_nid = cur['linked_nid']
            lnote = cur['lnote']
            next_title = cur['next_title']
            next_icon = cur['next_icon']
            next_cover = cur['next_cover']
            old_cover_value = (cur['eff']['cover'] or '') if not linked_nid else (lnote['cover'] or '')
            if cur['cover_changed']:
                if cover_rules.is_cover_handle(next_cover):
                    if linked_nid:
                        next_cover, event = _promote_for_write(
                            c, scope, wid=wid, target_kind='note', target_id=linked_nid,
                            collection_id=None, value=next_cover,
                            allowed_targets=[('note', linked_nid, None), ('item', rid, cid)],
                            current_cover=old_cover_value)
                    else:
                        next_cover, event = _promote_for_write(
                            c, scope, wid=wid, target_kind='item', target_id=rid,
                            collection_id=cid, value=next_cover,
                            allowed_targets=[('item', rid, cid)],
                            current_cover=old_cover_value)
                    if event:
                        events.append(event)
                else:
                    cover_store.touch_release(c, wid, old_cover_value)
            if linked_nid:
                if cur['title_changed']:
                    try:
                        store.commit_uploaded_note(
                            next_title, lnote['body'], uploads[-1][1],
                            connection=c, note_id=linked_nid,
                            expected=cur['upload_info']['expected'], deleted=False,
                            scope=scope, acquire_lock=False, verify_scope=True,
                            stamp_scope=False,
                        )
                    except RuntimeError as exc:
                        if str(exc) == 'collaboration_required':
                            raise HTTPException(409, 'collaboration_required') from None
                        raise HTTPException(409, 'item_changed') from None
                    except LookupError:
                        raise HTTPException(404, 'Item not found') from None
                    except ValueError:
                        raise HTTPException(422, 'Use a title of 1–180 characters without paths or brackets') from None
                if cur['icon_changed'] or cur['cover_changed']:
                    c.execute(
                        'UPDATE notes SET icon=%s, cover=%s WHERE id=%s AND workspace_id=%s',
                        (next_icon, next_cover, linked_nid, wid),
                    )
                props_changed = False
                if cur['changes'] is not None:
                    _p, _r, props_changed = property_store.upsert_note_properties(
                        c, wid, linked_nid, cur['changes'])
                if cur['title_changed'] or cur['icon_changed'] or cur['cover_changed'] or props_changed:
                    property_store.bump_linked_collection_content_revs(
                        c, wid, linked_nid, exclude_collection_id=cid)
                row_values = cur['base_values']
                effectful = bool(
                    cur['title_changed'] or cur['icon_changed'] or cur['cover_changed']
                    or props_changed or is_move
                )
            else:
                row_values = cur['stored_values'] if cur['stored_values'] is not None else {}
                effectful = True
            if linked_nid and not effectful:
                eff = cur['eff']
                scope.stamp(c)
                result = (eff, cur['props'], readable, int(cur['drow']['rev']),
                          int(cur['drow']['content_rev']))
            else:
                rec = c.execute(
                    """UPDATE collection_items
                       SET title=%s, icon=%s, cover=%s, values=%s::jsonb, position=%s,
                           rev=rev+1, updated=now()
                       WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s RETURNING *""",
                    (next_title, next_icon, next_cover,
                     json.dumps(row_values, ensure_ascii=False), cur['next_pos'],
                     rid, cid, wid, expected_item_rev),
                ).fetchone()
                if not rec:
                    raise HTTPException(409, 'item_changed')
                for new_pos, other_id, other_rev in cur['other_updates']:
                    updated = c.execute(
                        """UPDATE collection_items SET position=%s, rev=rev+1, updated=now()
                           WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                        (new_pos, other_id, cid, wid, other_rev),
                    ).fetchone()
                    if not updated:
                        raise HTTPException(409, 'item_changed')
                touched = c.execute(
                    """UPDATE collections SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
                    (cid, wid, expected_collection_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'collection_changed')
                eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
                if not eff:
                    raise HTTPException(409, 'item_changed')
                scope.stamp(c)
                if uploads:
                    commit_attempted = True
                result = (eff, cur['props'], readable, int(cur['drow']['rev']),
                          int(touched['content_rev']))
        eff, props, readable, coll_rev, content_rev = result
        cover_commands.deliver_events_safely(events)
        return {
            'item': rules.format_item(eff, props, readable),
            'collection_rev': coll_rev,
            'content_rev': content_rev,
        }
    except BaseException:
        if commit_attempted and uploads:
            store.log_ambiguous_commit('policy_lock_update_item')
        elif uploads:
            store.cleanup_note_objects(uploads)
        raise


def delete_item(scope, cid, rid, body):
    cid = identifier(cid)
    rid = identifier(rid)
    if not isinstance(body, dict) or set(body.keys()) - {'expected_collection_rev', 'expected_item_rev'}:
        raise ValueError('Invalid item delete payload')
    rules.reject_nul(body)
    expected_item_rev = rules.require_rev(body, 'expected_item_rev')
    expected_collection_rev = rules.require_rev(body, 'expected_collection_rev')
    wid = scope.principal.workspace_id
    with mutation(scope, False) as c:
        scope.can_create(c)
        drow = c.execute(
            'SELECT rev, content_rev FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        readable = collection_store.readable_note_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        if int(eff['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        deleted = c.execute(
            'DELETE FROM collection_items WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s RETURNING id',
            (rid, cid, wid, expected_item_rev),
        ).fetchone()
        if not deleted:
            raise HTTPException(409, 'item_changed')
        touched = c.execute(
            """UPDATE collections SET content_rev=content_rev+1, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
            (cid, wid, expected_collection_rev),
        ).fetchone()
        if not touched:
            raise HTTPException(409, 'collection_changed')
        return {
            'ok': True,
            'collection_rev': int(drow['rev']),
            'content_rev': int(touched['content_rev']),
        }


def duplicate_item(scope, cid, rid, body):
    cid = identifier(cid)
    rid = identifier(rid)
    if not isinstance(body, dict):
        raise ValueError('Invalid duplicate payload')
    rules.reject_nul(body)
    allowed = {
        'expected_collection_rev', 'expected_item_rev', 'expected_note_rev',
        'expected_properties_rev', 'create_document',
    }
    if set(body.keys()) - allowed:
        raise ValueError('Invalid duplicate payload')
    expected_item_rev = rules.require_rev(body, 'expected_item_rev')
    expected_collection_rev = rules.require_rev(body, 'expected_collection_rev')
    if 'expected_note_rev' in body:
        rules.strict_rev(body.get('expected_note_rev'), 'expected_note_rev')
    if 'expected_properties_rev' in body:
        rules.property_rev(body.get('expected_properties_rev'), 'expected_properties_rev')
    create_document = body.get('create_document', True)
    if type(create_document) is not bool:
        raise ValueError('create_document must be a boolean')
    wid = scope.principal.workspace_id

    def _require_linked_tokens():
        if 'expected_note_rev' not in body:
            raise ValueError('expected_note_rev is required for linked sources')
        if 'expected_properties_rev' not in body:
            raise ValueError('expected_properties_rev is required for linked sources')

    def _check_linked_tokens(eff):
        if int(eff['note_rev']) != body['expected_note_rev']:
            raise HTTPException(409, 'note_changed')
        if int(eff['properties_rev']) != body['expected_properties_rev']:
            raise HTTPException(409, 'properties_changed')

    if not create_document:
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (cid, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Collection not found')
            if int(drow['rev']) != expected_collection_rev:
                raise HTTPException(409, 'collection_changed')
            readable = collection_store.readable_note_ids(scope, c)
            eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
            if not eff:
                raise HTTPException(404, 'Item not found')
            if int(eff['rev']) != expected_item_rev:
                raise HTTPException(409, 'item_changed')
            linked_nid = str(eff['note_id']) if eff['note_id'] else None
            if linked_nid:
                _require_linked_tokens()
                if property_store.note_chain_restricted(c, wid, linked_nid):
                    raise HTTPException(409, 'restricted_source')
                _check_linked_tokens(eff)
            props = property_store.canonical_properties(
                c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            source_values = rules.visible_values(
                eff['values'] if isinstance(eff['values'], dict) else {}, props)
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items '
                'WHERE collection_id=%s AND workspace_id=%s',
                (cid, wid),
            ).fetchone()
            new_id = str(uuid.uuid4())
            copied_cover = _copy_cover(
                c, scope, wid, eff['cover'] or '',
                extra_note_id=(str(eff['note_id']) if eff.get('note_id') else None))
            rec = c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,NULL,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                (new_id, cid, wid, eff['title'], eff['icon'], copied_cover,
                 json.dumps(source_values, ensure_ascii=False), int(pos_row['next_pos'])),
            ).fetchone()
            touched = c.execute(
                """UPDATE collections SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
                (cid, wid, expected_collection_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'collection_changed')
            eff_new = collection_store.load_effective_item(c, wid, cid, new_id, readable)
            out = rules.format_item(eff_new or rec, props, readable)
            return {
                'item': out,
                'collection_rev': int(drow['rev']),
                'content_rev': int(touched['content_rev']),
            }

    with db() as c:
        scope.authenticate(c)
        scope.can_create(c)
        drow = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        readable = collection_store.readable_note_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        if int(eff['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        linked_nid = str(eff['note_id']) if eff['note_id'] else None
        source_note = None
        if linked_nid:
            _require_linked_tokens()
            if property_store.note_chain_restricted(c, wid, linked_nid):
                raise HTTPException(409, 'restricted_source')
            _check_linked_tokens(eff)
            source_note = c.execute(
                'SELECT id, title, body, icon, cover, rev FROM notes '
                'WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (linked_nid, wid),
            ).fetchone()
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        source_values = rules.visible_values(
            eff['values'] if isinstance(eff['values'], dict) else {}, props)
        title = title_ok(eff['title'])
        summary_body = rules.summary_body(drow['name'], source_values, props)
        icon = eff['icon'] or ''
        cover = _copy_cover(
            c, scope, wid, eff['cover'] or '',
            extra_note_id=(linked_nid if linked_nid else None))
        snapshot = commands.effective_snapshot(eff, source_note['body'] if source_note else None)
        previsible = rules.canonical_json(source_values)
        preprops = rules.canonical_json(props)
    new_id = str(uuid.uuid4())
    note_id = str(uuid.uuid4())
    pages = [{
        'note_id': note_id,
        'title': title,
        'body': summary_body,
        'icon': icon,
        'cover': cover,
    }]

    def apply(c):
        scope.can_create(c)
        drow2 = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, wid),
        ).fetchone()
        if not drow2:
            raise HTTPException(404, 'Collection not found')
        if int(drow2['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        readable2 = collection_store.readable_note_ids(scope, c)
        eff2 = collection_store.load_effective_item(c, wid, cid, rid, readable2)
        if not eff2:
            raise HTTPException(404, 'Item not found')
        if int(eff2['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        linked2 = str(eff2['note_id']) if eff2['note_id'] else None
        source_note2 = None
        if linked2:
            _require_linked_tokens()
            if property_store.note_chain_restricted(c, wid, linked2):
                raise HTTPException(409, 'restricted_source')
            _check_linked_tokens(eff2)
            source_note2 = c.execute(
                'SELECT id, title, body, icon, cover, rev FROM notes '
                'WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                (linked2, wid),
            ).fetchone()
        if commands.effective_snapshot(eff2, source_note2['body'] if source_note2 else None) != snapshot:
            raise HTTPException(409, 'item_changed')
        props2 = property_store.canonical_properties(
            c, wid, drow2['properties'] if isinstance(drow2['properties'], list) else [])
        if rules.canonical_json(props2) != preprops:
            raise HTTPException(409, 'collection_changed')
        values2 = rules.visible_values(
            eff2['values'] if isinstance(eff2['values'], dict) else {}, props2)
        if rules.canonical_json(values2) != previsible:
            raise HTTPException(409, 'item_changed')
        if rules.summary_body(drow2['name'], values2, props2) != summary_body:
            raise HTTPException(409, 'collection_changed')
        title2 = title_ok(eff2['title'])
        if title2 != title:
            raise HTTPException(409, 'item_changed')
        pos_row = c.execute(
            'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items '
            'WHERE collection_id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        copied_cover_apply = _copy_cover(
            c, scope, wid, cover, extra_note_id=(linked2 if linked2 else None))
        store.commit_uploaded_note(
            title, summary_body, pages[0]['key'],
            connection=c, new_note_id=note_id, acquire_lock=False,
            stamp_scope=False, scope=scope,
        )
        norm_icon = rules.normalize_note_icon(icon)
        norm_cover = rules.normalize_note_cover(copied_cover_apply)
        if norm_icon or norm_cover:
            property_store.apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
        c.execute(
            """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,icon,cover,values,position)
               VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
            (new_id, cid, wid, note_id, title2, norm_icon, norm_cover, int(pos_row['next_pos'])),
        )
        if values2:
            property_store.upsert_note_properties(c, wid, note_id, values2)
        touched = c.execute(
            """UPDATE collections SET content_rev=content_rev+1, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
            (cid, wid, expected_collection_rev),
        ).fetchone()
        if not touched:
            raise HTTPException(409, 'collection_changed')
        readable2 = collection_store.readable_note_ids(scope, c)
        eff_new = collection_store.load_effective_item(c, wid, cid, new_id, readable2)
        if not eff_new:
            raise HTTPException(409, 'item_changed')
        return eff_new, props2, readable2, int(drow2['rev']), int(touched['content_rev'])

    eff_new, props, readable, coll_rev, content_rev = _commit_linked_pages(
        scope, pages, apply, 'policy_lock_duplicate_item')
    return {
        'item': rules.format_item(eff_new, props, readable),
        'collection_rev': coll_rev,
        'content_rev': content_rev,
    }


def open_document(scope, cid, rid, body):
    cid = identifier(cid)
    rid = identifier(rid)
    if not isinstance(body, dict) or set(body.keys()) - {'expected_collection_rev', 'expected_item_rev'}:
        raise ValueError('Invalid open-document payload')
    rules.reject_nul(body)
    expected_item_rev = rules.require_rev(body, 'expected_item_rev')
    expected_collection_rev = rules.require_rev(body, 'expected_collection_rev')
    wid = scope.principal.workspace_id

    with db() as c:
        c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        scope.member(c)
        drow = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s',
            (cid, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        readable = collection_store.readable_note_ids(scope, c)
        eff = collection_store.load_effective_item(c, wid, cid, rid, readable)
        if not eff:
            raise HTTPException(404, 'Item not found')
        if int(eff['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        props = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        if eff['note_id']:
            return {
                'note_id': str(eff['note_id']),
                'item': rules.format_item(eff, props, readable),
                'collection_rev': int(drow['rev']),
                'content_rev': int(drow['content_rev']),
            }
        scope.can_create(c)
        title = title_ok(eff['title'])
        visible_vals = rules.visible_values(eff['values'] if isinstance(eff['values'], dict) else {}, props)
        summary_body = rules.summary_body(drow['name'], visible_vals, props)
        icon = eff['icon'] or ''
        cover = eff['cover'] or ''
        snapshot = commands.effective_snapshot(eff)
        previsible = rules.canonical_json(visible_vals)
        preprops = rules.canonical_json(props)

    note_id = str(uuid.uuid4())
    pages = [{
        'note_id': note_id,
        'title': title,
        'body': summary_body,
        'icon': icon,
        'cover': cover,
    }]

    def apply(c):
        scope.member(c)
        scope.can_create(c)
        drow = c.execute(
            'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
            (cid, wid),
        ).fetchone()
        if not drow:
            raise HTTPException(404, 'Collection not found')
        if int(drow['rev']) != expected_collection_rev:
            raise HTTPException(409, 'collection_changed')
        readable2 = collection_store.readable_note_ids(scope, c)
        eff2 = collection_store.load_effective_item(c, wid, cid, rid, readable2)
        if not eff2:
            raise HTTPException(404, 'Item not found')
        if int(eff2['rev']) != expected_item_rev:
            raise HTTPException(409, 'item_changed')
        if eff2['note_id']:
            raise HTTPException(409, 'item_changed')
        if commands.effective_snapshot(eff2) != snapshot:
            raise HTTPException(409, 'item_changed')
        props2 = property_store.canonical_properties(
            c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
        if rules.canonical_json(props2) != preprops:
            raise HTTPException(409, 'collection_changed')
        values2 = rules.visible_values(eff2['values'] if isinstance(eff2['values'], dict) else {}, props2)
        if rules.canonical_json(values2) != previsible or rules.summary_body(drow['name'], values2, props2) != summary_body:
            raise HTTPException(409, 'item_changed')
        copied_cover_open = _copy_cover(c, scope, wid, cover)
        store.commit_uploaded_note(
            title, summary_body, pages[0]['key'],
            connection=c, new_note_id=note_id, acquire_lock=False, stamp_scope=False,
            scope=scope,
        )
        norm_icon = rules.normalize_note_icon(icon)
        norm_cover = rules.normalize_note_cover(copied_cover_open)
        if norm_icon or norm_cover:
            property_store.apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
        updated_row = c.execute(
            """UPDATE collection_items SET note_id=%s, rev=rev+1, updated=now()
               WHERE id=%s AND collection_id=%s AND workspace_id=%s AND rev=%s RETURNING rev""",
            (note_id, rid, cid, wid, expected_item_rev),
        ).fetchone()
        if not updated_row:
            raise HTTPException(409, 'item_changed')
        if values2:
            property_store.upsert_note_properties(c, wid, note_id, values2)
        touched = c.execute(
            """UPDATE collections SET content_rev=content_rev+1, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
            (cid, wid, expected_collection_rev),
        ).fetchone()
        if not touched:
            raise HTTPException(409, 'collection_changed')
        readable3 = collection_store.readable_note_ids(scope, c)
        eff3 = collection_store.load_effective_item(c, wid, cid, rid, readable3)
        if not eff3:
            raise HTTPException(409, 'item_changed')
        return eff3, props2, readable3, int(drow['rev']), int(touched['content_rev'])

    eff, props, readable, coll_rev, content_rev = _commit_linked_pages(
        scope, pages, apply, 'policy_lock_open_document')
    return {
        'note_id': note_id,
        'item': rules.format_item(eff, props, readable),
        'collection_rev': coll_rev,
        'content_rev': content_rev,
    }


def attach_notes(scope, cid, body):
    cid = identifier(cid)
    if not isinstance(body, dict) or set(body.keys()) - {'note_ids', 'expected_collection_rev'}:
        raise ValueError('Invalid attach-notes payload')
    rules.reject_nul(body)
    raw_ids = body.get('note_ids')
    if not isinstance(raw_ids, list) or not raw_ids or len(raw_ids) > 100:
        raise ValueError('note_ids must be a non-empty list of up to 100 IDs')
    note_ids = []
    seen = set()
    for raw_nid in raw_ids:
        if not isinstance(raw_nid, str):
            raise ValueError('Invalid note id')
        nid = identifier(raw_nid)
        if nid not in seen:
            seen.add(nid)
            note_ids.append(nid)
    expected_rev = rules.require_rev(body, 'expected_collection_rev')
    with mutation(scope, False) as c:
        return attach_notes_in_tx(c, scope, cid, note_ids, expected_rev)


def attach_notes_in_tx(c, scope, cid, note_ids, expected_rev):
    """Transaction-local attach behavior shared by the route and template apply."""
    wid = scope.principal.workspace_id
    scope.can_create(c)
    drow = c.execute(
        'SELECT * FROM collections WHERE id=%s AND workspace_id=%s FOR UPDATE',
        (cid, wid),
    ).fetchone()
    if not drow:
        raise HTTPException(404, 'Collection not found')
    if int(drow['rev']) != expected_rev:
        raise HTTPException(409, 'collection_changed')
    readable = collection_store.readable_note_ids(scope, c)
    for nid in note_ids:
        if nid not in readable:
            raise HTTPException(404, 'Note not found')
    notes = c.execute(
        'SELECT id, title, icon, cover FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
        (wid, note_ids),
    ).fetchall()
    note_map = {str(n['id']): n for n in notes}
    if len(note_map) != len(note_ids):
        raise HTTPException(404, 'Note not found')
    for nid in note_ids:
        if cover_rules.is_cover_handle(note_map[nid]['cover'] or ''):
            _copy_cover(c, scope, wid, note_map[nid]['cover'], extra_note_id=nid)
    existing_rows = c.execute(
        'SELECT id, note_id FROM collection_items WHERE collection_id=%s AND workspace_id=%s AND note_id=ANY(%s::uuid[])',
        (cid, wid, note_ids),
    ).fetchall()
    existing_by_note = {str(r['note_id']): str(r['id']) for r in existing_rows}
    pos_row = c.execute(
        'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items '
        'WHERE collection_id=%s AND workspace_id=%s',
        (cid, wid),
    ).fetchone()
    next_pos = int(pos_row['next_pos'])
    attached_ids = []
    already_attached = []
    for nid in note_ids:
        if nid in existing_by_note:
            already_attached.append(nid)
            continue
        n = note_map[nid]
        rid = str(uuid.uuid4())
        inserted = c.execute(
            """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,icon,cover,values,position)
               VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)
               ON CONFLICT (collection_id, note_id) WHERE note_id IS NOT NULL DO NOTHING
               RETURNING id""",
            (rid, cid, wid, nid, n['title'], n['icon'], n['cover'], next_pos),
        ).fetchone()
        if inserted:
            attached_ids.append(str(inserted['id']))
            next_pos += 1
        else:
            existing = c.execute(
                'SELECT id FROM collection_items WHERE collection_id=%s AND workspace_id=%s AND note_id=%s',
                (cid, wid, nid),
            ).fetchone()
            if not existing:
                raise HTTPException(409, 'collection_changed')
            existing_by_note[nid] = str(existing['id'])
            already_attached.append(nid)
    new_content_rev = int(drow['content_rev'])
    if attached_ids:
        touched = c.execute(
            """UPDATE collections SET content_rev=content_rev+1, updated=now()
               WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
            (cid, wid, expected_rev),
        ).fetchone()
        if not touched:
            raise HTTPException(409, 'collection_changed')
        new_content_rev = int(touched['content_rev'])
    props = property_store.canonical_properties(
        c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
    attached = []
    if attached_ids:
        eff_rows = c.execute(
            collection_store.EFFECTIVE_ITEMS_CTE
            + ' SELECT * FROM effective_rows WHERE id = ANY(%s::uuid[])',
            (cid, wid, sorted(readable), attached_ids),
        ).fetchall()
        eff_map = {str(r['id']): r for r in eff_rows}
        for item_id in attached_ids:
            eff = eff_map.get(item_id)
            if not eff:
                raise HTTPException(404, 'Note not found')
            attached.append(rules.format_item(eff, props, readable))
    return {
        'attached': attached,
        'already_attached': already_attached,
        'collection_rev': int(drow['rev']),
        'content_rev': new_content_rev,
    }
