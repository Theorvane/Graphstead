"""SQL-only note-template persistence, receipts, apply planning and atomic commit."""
import hashlib
import json
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException

from . import collection_writes, property_store, store
from .application import note_template_commands as commands
from .domain import note_template_rules as rules
from .domain.note_template_rules import NoteTemplateError
from .infra.storage import db


def _iso(value):
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')
    return str(value)


def _template_id(value, *, code='template_not_found'):
    return rules.canonical_uuid(value, code=code)


def _require_member(c, scope):
    if getattr(scope.principal, 'token_id', None):
        raise HTTPException(403, 'template_forbidden')
    try:
        scope.authenticate(c)
        scope.member(c)
    except HTTPException as exc:
        if exc.status_code == 401:
            raise
        raise HTTPException(403, 'template_forbidden') from None


def _require_create(c, scope):
    _require_member(c, scope)
    try:
        scope.can_create(c)
    except HTTPException as exc:
        if exc.status_code == 401:
            raise
        raise HTTPException(403, 'template_forbidden') from None


def _capabilities(c, scope):
    row = c.execute(
        """SELECT m.role, u.disabled AS disabled
             FROM workspace_members m JOIN app_users u ON u.id=m.user_id
            WHERE m.workspace_id=%s AND m.user_id=%s""",
        (scope.principal.workspace_id, scope.principal.user_id),
    ).fetchone()
    allowed = bool(
        row is not None and not row['disabled']
        and row['role'] in ('owner', 'editor')
        and not getattr(scope.principal, 'token_id', None)
    )
    return allowed, allowed


def load_definitions(c, workspaces_id) -> list[dict]:
    rows = c.execute(
        'SELECT id, name, type, options, rev FROM property_definitions WHERE workspace_id=%s ORDER BY id',
        (workspaces_id,),
    ).fetchall()
    return [
        {
            'id': r['id'],
            'name': r['name'],
            'type': r['type'],
            'options': r['options'] if isinstance(r['options'], list) else [],
            'rev': int(r['rev']),
        }
        for r in rows
    ]


def _definition_snapshot(definitions, keys):
    by_id = {d['id']: d for d in definitions}
    out = {}
    for key in sorted(set(keys)):
        d = by_id.get(key)
        if d is None:
            out[key] = None
        else:
            out[key] = {
                'type': d['type'],
                'options': d['options'],
                'rev': int(d['rev']),
            }
    return out


def _stored_links(c, wid, template_id):
    stored_ids = [
        str(r['collection_id']) for r in c.execute(
            'SELECT collection_id FROM note_template_collections '
            'WHERE workspace_id=%s AND template_id=%s ORDER BY collection_id',
            (wid, template_id),
        ).fetchall()
    ]
    return stored_ids


def _resolve_collections(c, wid, collection_ids):
    if not collection_ids:
        return []
    rows = c.execute(
        """SELECT id, name, rev, content_rev FROM collections
            WHERE workspace_id=%s AND id=ANY(%s::uuid[])
            ORDER BY id""",
        (wid, list(collection_ids)),
    ).fetchall()
    if len(rows) != len(set(collection_ids)):
        raise HTTPException(404, 'template_collection_unavailable')
    return [
        {
            'id': str(r['id']),
            'name': r['name'],
            'rev': int(r['rev']),
            'content_rev': int(r['content_rev']),
        }
        for r in rows
    ]


def _stored_collections(c, wid, template_id):
    stored_ids = _stored_links(c, wid, template_id)
    if not stored_ids:
        return [], False
    rows = c.execute(
        """SELECT id, name, rev, content_rev FROM collections
            WHERE workspace_id=%s AND id=ANY(%s::uuid[]) ORDER BY id""",
        (wid, stored_ids),
    ).fetchall()
    live = {
        str(r['id']): {
            'id': str(r['id']),
            'name': r['name'],
            'rev': int(r['rev']),
            'content_rev': int(r['content_rev']),
        }
        for r in rows
    }
    visible = [live[cid] for cid in stored_ids if cid in live]
    return visible, len(visible) != len(stored_ids)


def _row_fields(row):
    props = row['properties'] if isinstance(row['properties'], dict) else {}
    return {
        'name': row['name'],
        'description': row['description'],
        'title_pattern': row['title_pattern'],
        'body': row['body'],
        'icon': row['icon'],
        'cover': row['cover'],
        'properties': dict(props),
    }


def _detail(c, wid, row):
    definitions = load_definitions(c, wid)
    stored_props = row['properties'] if isinstance(row['properties'], dict) else {}
    issues = []
    if not rules.property_values_valid(stored_props, definitions):
        issues.append('properties_invalid')
    collections, unavailable = _stored_collections(c, wid, str(row['id']))
    if unavailable:
        issues.append('collections_unavailable')
    return {
        'id': str(row['id']),
        'rev': int(row['rev']),
        'name': row['name'],
        'description': row['description'],
        'title_pattern': row['title_pattern'],
        'body': row['body'],
        'icon': row['icon'],
        'cover': row['cover'],
        'properties': dict(stored_props),
        'collection_ids': [item['id'] for item in collections],
        'created': _iso(row['created']),
        'updated': _iso(row['updated']),
        'issues': issues,
    }


def list_templates(c, scope):
    _require_member(c, scope)
    wid = str(scope.principal.workspace_id)
    rows = c.execute(
        """SELECT id, rev, name, description, icon, updated
             FROM note_templates WHERE workspace_id=%s
            ORDER BY updated DESC, id LIMIT 100""",
        (wid,),
    ).fetchall()
    can_manage, can_create_root = _capabilities(c, scope)
    return {
        'templates': [
            {
                'id': str(r['id']),
                'rev': int(r['rev']),
                'name': r['name'],
                'description': r['description'],
                'icon': r['icon'],
                'updated': _iso(r['updated']),
            }
            for r in rows
        ],
        'can_manage': can_manage,
        'can_create_root': can_create_root,
    }


def get_template(c, scope, tid, *, lock=False):
    _require_member(c, scope)
    tid = _template_id(tid)
    wid = str(scope.principal.workspace_id)
    suffix = ' FOR UPDATE' if lock else ''
    row = c.execute(
        'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s' + suffix,
        (wid, tid),
    ).fetchone()
    if not row:
        raise HTTPException(404, 'template_not_found')
    return _detail(c, wid, row)


def _fallback_fingerprint(operation, command):
    cleaned = {
        k: v for k, v in command.items()
        if k not in ('request_id', 'fingerprint', 'instant')
    }
    try:
        raw = json.dumps(
            {'operation': operation, 'body': cleaned},
            sort_keys=True, ensure_ascii=False, separators=(',', ':'), default=str,
            allow_nan=False,
        ).encode('utf-8')
    except (ValueError, TypeError, UnicodeError, OverflowError):
        raise HTTPException(400, 'template_invalid') from None
    return hashlib.sha256(raw).digest()


def _receipt_row(c, wid, uid, request_id):
    return c.execute(
        """SELECT * FROM note_template_requests
            WHERE workspace_id=%s AND user_id=%s AND request_id=%s""",
        (wid, uid, request_id),
    ).fetchone()


def _purge_receipts(c, wid):
    c.execute(
        """DELETE FROM note_template_requests
            WHERE workspace_id=%s AND created < clock_timestamp() - interval '24 hours'""",
        (wid,),
    )


def check_rate(c, scope):
    wid = str(scope.principal.workspace_id)
    uid = str(scope.principal.user_id)
    workspace_count = int(c.execute(
        """SELECT count(*) AS n FROM note_template_requests
            WHERE workspace_id=%s AND created > clock_timestamp() - interval '1 minute'""",
        (wid,),
    ).fetchone()['n'])
    actor_count = int(c.execute(
        """SELECT count(*) AS n FROM note_template_requests
            WHERE workspace_id=%s AND user_id=%s
              AND created > clock_timestamp() - interval '1 minute'""",
        (wid, uid),
    ).fetchone()['n'])
    if workspace_count >= 60 or actor_count >= 20:
        raise HTTPException(429, 'template_rate_limited', headers={'Retry-After': '60'})


def _replay_receipt(c, scope, operation, row):
    if operation == 'apply':
        note_id = str(row['result_id'])
        live = c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND id=%s AND NOT deleted',
            (scope.principal.workspace_id, note_id),
        ).fetchone()
        if not live or note_id not in set(scope.ids(c, 'read')):
            raise HTTPException(404, 'template_not_found')
        return {'note_id': note_id, 'rev': int(row['result_rev'])}
    if operation == 'delete':
        return {'id': str(row['result_id']), 'deleted': True}
    return {'id': str(row['result_id']), 'rev': int(row['result_rev'])}


def _insert_receipt(c, wid, uid, request_id, fingerprint_bytes, result_id, result_rev):
    if not isinstance(fingerprint_bytes, (bytes, bytearray)) or len(fingerprint_bytes) != 32:
        raise HTTPException(400, 'template_invalid')
    c.execute(
        """INSERT INTO note_template_requests(
             workspace_id, user_id, request_id, fingerprint, result_id, result_rev)
           VALUES(%s,%s,%s,%s,%s,%s)""",
        (wid, uid, request_id, bytes(fingerprint_bytes), str(result_id), int(result_rev)),
    )


def _write_links(c, wid, tid, collection_ids):
    for cid in sorted(collection_ids):
        c.execute(
            """INSERT INTO note_template_collections(workspace_id, template_id, collection_id)
               VALUES(%s,%s,%s)""",
            (wid, tid, cid),
        )


def _check_complete_receipt(command, fingerprint_bytes):
    request_id = command.get('request_id')
    if not isinstance(request_id, str):
        raise HTTPException(400, 'template_invalid')
    try:
        request_id = rules.canonical_uuid(request_id)
    except NoteTemplateError:
        raise HTTPException(400, 'template_invalid') from None
    if fingerprint_bytes is None:
        fingerprint_bytes = _fallback_fingerprint(command.get('operation', ''), command)
    if not isinstance(fingerprint_bytes, (bytes, bytearray)) or len(fingerprint_bytes) != 32:
        raise HTTPException(400, 'template_invalid')
    return request_id, bytes(fingerprint_bytes)


def write_template(c, scope, operation, command):
    """Create/update/delete/duplicate under the caller's POLICY_LOCK transaction."""
    _require_create(c, scope)
    wid = str(scope.principal.workspace_id)
    uid = str(scope.principal.user_id)
    if operation not in ('create', 'update', 'delete', 'duplicate'):
        raise HTTPException(400, 'template_invalid')
    request_id, fp = _check_complete_receipt(command, command.get('fingerprint'))
    _purge_receipts(c, wid)
    existing = _receipt_row(c, wid, uid, request_id)
    if existing is not None:
        if bytes(existing['fingerprint']) != fp:
            raise HTTPException(409, 'template_request_reused')
        return _replay_receipt(c, scope, operation, existing)
    check_rate(c, scope)

    definitions = load_definitions(c, wid)

    if operation == 'create':
        fields = command.get('fields')
        if not isinstance(fields, dict):
            raise HTTPException(400, 'template_invalid')
        fields = rules.validate_fields(fields, definitions)
        collections = _resolve_collections(c, wid, fields['collection_ids'])
        cap = int(c.execute(
            'SELECT count(*) AS n FROM note_templates WHERE workspace_id=%s', (wid,)
        ).fetchone()['n'])
        if cap >= 100:
            raise HTTPException(409, 'template_limit')
        tid = command.get('new_template_id')
        if tid is None:
            tid = str(uuid.uuid4())
        else:
            tid = rules.canonical_uuid(tid, code='template_invalid')
        c.execute(
            """INSERT INTO note_templates(
                 workspace_id, id, name, description, title_pattern, body,
                 icon, cover, properties, created_by)
               VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
            (wid, tid, fields['name'], fields['description'], fields['title_pattern'],
             fields['body'], fields['icon'], fields['cover'],
             json.dumps(fields['properties'], ensure_ascii=False), uid),
        )
        _write_links(c, wid, tid, [x['id'] for x in collections])
        _insert_receipt(c, wid, uid, request_id, fp, tid, 1)
        return {'id': tid, 'rev': 1}

    if operation == 'update':
        tid = _template_id(command.get('template_id'))
        expected_rev = rules.strict_rev(command.get('expected_rev'))
        row = c.execute(
            'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, tid),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'template_not_found')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'template_changed')
        current_collections, unavailable = _stored_collections(c, wid, tid)
        if unavailable and not command.get('remove_unavailable'):
            raise HTTPException(409, 'template_dependencies_changed')
        fields = command.get('fields')
        if not isinstance(fields, dict):
            raise HTTPException(400, 'template_invalid')
        fields = rules.validate_fields(fields, definitions)
        collections = _resolve_collections(c, wid, fields['collection_ids'])
        updated = c.execute(
            """UPDATE note_templates
                  SET name=%s, description=%s, title_pattern=%s, body=%s,
                      icon=%s, cover=%s, properties=%s::jsonb,
                      rev=rev+1, updated=now()
                WHERE workspace_id=%s AND id=%s AND rev=%s
                RETURNING rev""",
            (fields['name'], fields['description'], fields['title_pattern'], fields['body'],
             fields['icon'], fields['cover'], json.dumps(fields['properties'], ensure_ascii=False),
             wid, tid, expected_rev),
        ).fetchone()
        if not updated:
            raise HTTPException(409, 'template_changed')
        c.execute(
            'DELETE FROM note_template_collections WHERE workspace_id=%s AND template_id=%s',
            (wid, tid),
        )
        _write_links(c, wid, tid, [x['id'] for x in collections])
        new_rev = int(updated['rev'])
        _insert_receipt(c, wid, uid, request_id, fp, tid, new_rev)
        return {'id': tid, 'rev': new_rev}

    if operation == 'delete':
        tid = _template_id(command.get('template_id'))
        expected_rev = rules.strict_rev(command.get('expected_rev'))
        row = c.execute(
            'SELECT rev FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, tid),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'template_not_found')
        if int(row['rev']) != expected_rev:
            raise HTTPException(409, 'template_changed')
        deleted = c.execute(
            'DELETE FROM note_templates WHERE workspace_id=%s AND id=%s AND rev=%s RETURNING id',
            (wid, tid, expected_rev),
        ).fetchone()
        if not deleted:
            raise HTTPException(409, 'template_changed')
        _insert_receipt(c, wid, uid, request_id, fp, tid, expected_rev)
        return {'id': tid, 'deleted': True}

    # duplicate
    source_id = _template_id(command.get('template_id'))
    expected_rev = rules.strict_rev(command.get('expected_rev'))
    row = c.execute(
        'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
        (wid, source_id),
    ).fetchone()
    if not row:
        raise HTTPException(404, 'template_not_found')
    if int(row['rev']) != expected_rev:
        raise HTTPException(409, 'template_changed')
    stored_props = row['properties'] if isinstance(row['properties'], dict) else {}
    if not rules.property_values_valid(stored_props, definitions):
        raise HTTPException(409, 'template_dependencies_changed')
    collections, unavailable = _stored_collections(c, wid, source_id)
    if unavailable:
        raise HTTPException(409, 'template_dependencies_changed')
    new_name = rules.validate_name(command.get('name'))
    fields = rules.validate_fields({
        **_row_fields(row),
        'name': new_name,
        'collection_ids': [x['id'] for x in collections],
    }, definitions)
    cap = int(c.execute(
        'SELECT count(*) AS n FROM note_templates WHERE workspace_id=%s', (wid,)
    ).fetchone()['n'])
    if cap >= 100:
        raise HTTPException(409, 'template_limit')
    new_id = command.get('new_template_id')
    if new_id is None:
        new_id = str(uuid.uuid4())
    else:
        new_id = rules.canonical_uuid(new_id, code='template_invalid')
    c.execute(
        """INSERT INTO note_templates(
             workspace_id, id, name, description, title_pattern, body,
             icon, cover, properties, created_by)
           VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
        (wid, new_id, fields['name'], fields['description'], fields['title_pattern'],
         fields['body'], fields['icon'], fields['cover'],
         json.dumps(fields['properties'], ensure_ascii=False), uid),
    )
    _write_links(c, wid, new_id, fields['collection_ids'])
    _insert_receipt(c, wid, uid, request_id, fp, new_id, 1)
    return {'id': new_id, 'rev': 1}


def _parent_path(c, wid, parent_id, lock=False):
    if parent_id is None:
        return []
    parent_id = rules.canonical_uuid(parent_id, code='template_invalid')
    chain = []
    seen = set()
    cursor = parent_id
    while cursor:
        if cursor in seen:
            raise HTTPException(404, 'template_parent_unavailable')
        seen.add(cursor)
        row = c.execute(
            'SELECT id, parent_id, title, rev, deleted FROM notes '
            'WHERE workspace_id=%s AND id=%s',
            (wid, cursor),
        ).fetchone()
        if not row or row['deleted']:
            raise HTTPException(404, 'template_parent_unavailable')
        chain.append({
            'id': str(row['id']),
            'title': row['title'],
            'rev': int(row['rev']),
        })
        cursor = str(row['parent_id']) if row['parent_id'] else None
    chain.reverse()
    if lock:
        ids = [entry['id'] for entry in chain]
        c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND id=ANY(%s::uuid[]) ORDER BY id FOR UPDATE',
            (wid, ids),
        ).fetchall()
        # Re-read after locking so the captured revisions match the locked rows.
        chain = []
        for entry_id in ids:
            row = c.execute(
                'SELECT id, parent_id, title, rev, deleted FROM notes WHERE workspace_id=%s AND id=%s',
                (wid, entry_id),
            ).fetchone()
            if not row or row['deleted']:
                raise HTTPException(404, 'template_parent_unavailable')
            chain.append({'id': str(row['id']), 'title': row['title'], 'rev': int(row['rev'])})
    return chain


def _lock_template_property_rows(c, wid, row, lock):
    defs = load_definitions(c, wid)
    if lock:
        keys = sorted((row['properties'] if isinstance(row['properties'], dict) else {}).keys())
        if keys:
            c.execute(
                'SELECT id FROM property_definitions WHERE workspace_id=%s AND id=ANY(%s::text[]) '
                'ORDER BY id FOR UPDATE',
                (wid, keys),
            ).fetchall()
            defs = load_definitions(c, wid)
    return defs


def plan_apply(c, scope, command, instant, *, lock=False):
    """Validate apply inputs; return a replay receipt marker or a deterministic plan."""
    _require_create(c, scope)
    wid = str(scope.principal.workspace_id)
    uid = str(scope.principal.user_id)
    request_id = command.get('request_id')
    fingerprint_bytes = command.get('fingerprint')
    if request_id is not None:
        request_id = rules.canonical_uuid(request_id)
        if fingerprint_bytes is None:
            fingerprint_bytes = _fallback_fingerprint('apply', command)
        if not isinstance(fingerprint_bytes, (bytes, bytearray)) or len(fingerprint_bytes) != 32:
            raise HTTPException(400, 'template_invalid')
        fingerprint_bytes = bytes(fingerprint_bytes)
        if lock:
            _purge_receipts(c, wid)
        existing = _receipt_row(c, wid, uid, request_id)
        if existing is not None and not lock:
            expired = c.execute(
                "SELECT (%s::timestamptz <= clock_timestamp() - interval '24 hours') AS expired",
                (existing['created'],),
            ).fetchone()['expired']
            if expired:
                existing = None
        if existing is not None:
            if bytes(existing['fingerprint']) != fingerprint_bytes:
                raise HTTPException(409, 'template_request_reused')
            return {'replay': _replay_receipt(c, scope, 'apply', existing)}
        check_rate(c, scope)
    if not isinstance(instant, datetime) or instant.tzinfo is None:
        raise HTTPException(400, 'template_invalid')
    instant = instant.astimezone(timezone.utc)
    template_id = _template_id(command.get('template_id'))
    expected_rev = rules.strict_rev(command.get('expected_rev'))
    parent_id = command.get('parent_id')
    if parent_id is not None:
        parent_id = rules.canonical_uuid(parent_id, code='template_invalid')
    title = rules.validate_title_input(command.get('title', ''))
    timezone_name = rules.validate_timezone(command.get('timezone'))
    note_id = command.get('note_id') or str(uuid.uuid4())
    note_id = rules.canonical_uuid(note_id, code='template_invalid')

    suffix = ' FOR UPDATE' if lock else ''
    row = c.execute(
        'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s' + suffix,
        (wid, template_id),
    ).fetchone()
    if not row:
        raise HTTPException(404, 'template_not_found')
    if int(row['rev']) != expected_rev:
        raise HTTPException(409, 'template_changed')

    definitions = _lock_template_property_rows(c, wid, row, lock)
    stored_props = row['properties'] if isinstance(row['properties'], dict) else {}
    if not rules.property_values_valid(stored_props, definitions):
        raise HTTPException(409, 'template_dependencies_changed')
    collections, unavailable = _stored_collections(c, wid, template_id)
    if unavailable:
        raise HTTPException(409, 'template_dependencies_changed')
    if lock and collections:
        c.execute(
            'SELECT id FROM collections WHERE workspace_id=%s AND id=ANY(%s::uuid[]) '
            'ORDER BY id FOR UPDATE',
            (wid, [item['id'] for item in collections]),
        ).fetchall()
        collections, unavailable = _stored_collections(c, wid, template_id)
        if unavailable:
            raise HTTPException(409, 'template_dependencies_changed')

    fields = _row_fields(row)
    fields['collection_ids'] = [item['id'] for item in collections]
    try:
        fields = rules.validate_fields(fields, definitions)
    except NoteTemplateError:
        raise HTTPException(409, 'template_dependencies_changed') from None

    if parent_id is not None:
        try:
            scope.require(parent_id, 'write', c)
        except HTTPException:
            raise HTTPException(404, 'template_parent_unavailable') from None
        parent_row = c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND id=%s AND NOT deleted',
            (wid, parent_id),
        ).fetchone()
        if not parent_row:
            raise HTTPException(404, 'template_parent_unavailable')
    parent_path = _parent_path(c, wid, parent_id, lock=lock)
    if lock and parent_id is not None:
        c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, parent_id),
        ).fetchone()

    definition_keys = list(stored_props.keys())
    definitions_snapshot = _definition_snapshot(definitions, definition_keys)
    try:
        plan = commands.build_apply_plan(
            fields,
            definitions,
            template_id=template_id,
            template_rev=expected_rev,
            property_definitions_snapshot=definitions_snapshot,
            collection_snapshots=collections,
            parent_id=parent_id,
            parent_path=parent_path,
            title=title,
            timezone=timezone_name,
            instant=instant,
            note_id=note_id,
            request_id=request_id,
            fingerprint_bytes=fingerprint_bytes,
        )
    except NoteTemplateError as exc:
        if exc.code == 'template_title_invalid':
            raise HTTPException(422, 'template_title_invalid') from None
        if exc.code == 'template_dependencies_changed':
            raise HTTPException(409, 'template_dependencies_changed') from None
        if exc.code == 'template_timezone_invalid':
            raise HTTPException(400, 'template_timezone_invalid') from None
        if exc.code in ('template_pattern_invalid', 'template_photo_unsupported',
                        'template_property_invalid', 'template_invalid'):
            raise HTTPException(409, 'template_dependencies_changed') from None
        raise HTTPException(409, 'template_changed') from None
    return plan


def compare_apply_plans(preflight, locked):
    """Return a conflict code when fresh inputs differ from the preflight plan."""
    if locked.get('replay') is not None:
        return 'replay'
    for key in ('template_rev', 'template_fields'):
        if preflight.get(key) != locked.get(key):
            return 'template_changed'
    for key in ('parent_id', 'parent_path'):
        if preflight.get(key) != locked.get(key):
            return 'template_parent_unavailable' if key == 'parent_id' else 'template_changed'
    for key in ('definitions', 'collections'):
        if preflight.get(key) != locked.get(key):
            return 'template_dependencies_changed'
    for key in ('rendered_title', 'body', 'icon', 'cover', 'properties', 'timezone'):
        if preflight.get(key) != locked.get(key):
            return 'template_changed'
    return None


def commit_apply(c, scope, plan, note_id, key):
    """Commit one fully planned page using an already-uploaded immutable object key."""
    _require_create(c, scope)
    wid = str(scope.principal.workspace_id)
    uid = str(scope.principal.user_id)
    note_id = rules.canonical_uuid(note_id, code='template_invalid')
    if note_id != plan.get('note_id'):
        raise HTTPException(409, 'template_changed')
    title = plan.get('rendered_title')
    body = plan.get('body')
    if type(title) is not str or type(body) is not str:
        raise HTTPException(409, 'template_changed')
    try:
        icon = rules.validate_icon(plan.get('icon'))
        cover = rules.validate_template_cover(plan.get('cover'))
    except NoteTemplateError:
        raise HTTPException(409, 'template_dependencies_changed') from None
    if cover and not rules.cover_rules.is_preset(cover):
        raise HTTPException(409, 'template_dependencies_changed')
    store.commit_uploaded_note(
        title, body, key,
        connection=c, scope=scope, parent_id=plan.get('parent_id'),
        new_note_id=note_id, acquire_lock=False, stamp_scope=False,
    )
    property_store.apply_note_metadata(c, wid, note_id, icon, cover)
    property_store.upsert_note_properties(c, wid, note_id, plan.get('properties') or {})
    for collection in plan.get('collections') or []:
        collection_writes.attach_notes_in_tx(
            c, scope, collection['id'], [note_id], int(collection['rev']),
        )
    request_id = plan.get('request_id')
    fingerprint_bytes = plan.get('fingerprint')
    if request_id is not None:
        request_id = rules.canonical_uuid(request_id)
        if fingerprint_bytes is None:
            fingerprint_bytes = _fallback_fingerprint('apply', plan)
        _insert_receipt(c, wid, uid, request_id, fingerprint_bytes, note_id, 1)
    scope.stamp(c)
    return {'note_id': note_id, 'rev': 1}


def lock_apply_inputs(c, scope, template_id, parent_id):
    """Lock template, definition, collection and parent rows in stable order."""
    wid = str(scope.principal.workspace_id)
    template_id = _template_id(template_id)
    row = c.execute(
        'SELECT * FROM note_templates WHERE workspace_id=%s AND id=%s FOR UPDATE',
        (wid, template_id),
    ).fetchone()
    if not row:
        raise HTTPException(404, 'template_not_found')
    keys = sorted((row['properties'] if isinstance(row['properties'], dict) else {}).keys())
    if keys:
        c.execute(
            'SELECT id FROM property_definitions WHERE workspace_id=%s AND id=ANY(%s::text[]) '
            'ORDER BY id FOR UPDATE',
            (wid, keys),
        ).fetchall()
    link_ids = [
        str(r['collection_id']) for r in c.execute(
            'SELECT collection_id FROM note_template_collections '
            'WHERE workspace_id=%s AND template_id=%s ORDER BY collection_id',
            (wid, template_id),
        ).fetchall()
    ]
    if link_ids:
        c.execute(
            'SELECT id FROM collections WHERE workspace_id=%s AND id=ANY(%s::uuid[]) '
            'ORDER BY id FOR UPDATE',
            (wid, link_ids),
        ).fetchall()
    if parent_id is not None:
        parent_id = rules.canonical_uuid(parent_id, code='template_invalid')
        c.execute(
            'SELECT id FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, parent_id),
        ).fetchone()
    return row


def record_receipt(c, scope, request_id, fingerprint_bytes, result_id, result_rev):
    """Write one request receipt row inside a transaction already holding the lock."""
    wid = str(scope.principal.workspace_id)
    uid = str(scope.principal.user_id)
    request_id = rules.canonical_uuid(request_id)
    if not isinstance(fingerprint_bytes, (bytes, bytearray)) or len(fingerprint_bytes) != 32:
        raise HTTPException(400, 'template_invalid')
    _insert_receipt(c, wid, uid, request_id, bytes(fingerprint_bytes), result_id, result_rev)
