"""Workspace property catalog, note-value CAS and definition synchronization."""
import json

from fastapi import HTTPException

from .domain import collection_rules as rules
from .application import collection_commands as commands

MAX_OPTIONS = rules.MAX_OPTIONS
MAX_REWRITE_ROWS = rules.MAX_REWRITE_ROWS


def catalog_defs(c, wid) -> dict:
    rows = c.execute(
        'SELECT id, name, type, options, rev FROM property_definitions WHERE workspace_id=%s',
        (wid,),
    ).fetchall()
    return {r['id']: r for r in rows}


def canonical_properties(c, wid, props, catalog=None) -> list[dict]:
    catalog = catalog if catalog is not None else catalog_defs(c, wid)
    return rules.normalize_canonical_properties(props, catalog)


def property_definition_compat(c, wid, props, previous_props=None, collection_id=None, *, lock=False):
    """Check catalog compatibility and compute the merged option list without writing."""
    suffix = ' FOR UPDATE' if lock else ''
    merged_changes = {}
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        if not isinstance(pid, str) or not rules.PROP_ID_RE.fullmatch(pid) or ptype not in rules.PROP_TYPES:
            continue
        existing = c.execute(
            'SELECT name, type, options, rev FROM property_definitions WHERE workspace_id=%s AND id=%s' + suffix,
            (wid, pid),
        ).fetchone()
        if not existing:
            continue
        if existing['type'] != ptype:
            raise HTTPException(409, 'property_id_in_use')
        current_opts = [
            o for o in (existing['options'] if isinstance(existing['options'], list) else [])
            if isinstance(o, dict) and isinstance(o.get('value'), str)
        ]
        merged = [dict(o) for o in current_opts]
        seen = {o['value'] for o in merged}
        if ptype in ('select', 'multi_select'):
            for opt in (prop.get('options') or []):
                if isinstance(opt, dict) and isinstance(opt.get('value'), str) and opt['value'] not in seen:
                    merged.append({'value': opt['value'], 'color': opt.get('color', 'gray')})
                    seen.add(opt['value'])
        if len(merged) > MAX_OPTIONS:
            raise HTTPException(409, 'option_limit_exceeded')
        merged_changes[pid] = merged
    return merged_changes


def canonical_write_properties(c, wid, props, *, lock=False):
    """Resolve validated request properties to the canonical options they merge to."""
    merged_changes = property_definition_compat(c, wid, props, lock=lock)
    resolved = []
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        clean = json.loads(json.dumps(prop))
        pid = clean.get('id')
        if clean.get('type') in ('select', 'multi_select') and pid in merged_changes:
            clean['options'] = [dict(option) for option in merged_changes[pid]]
        resolved.append(clean)
    return resolved


def validate_catalog_option_order_color(c, wid, props, *, lock=False):
    suffix = ' FOR UPDATE' if lock else ''
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        if not isinstance(pid, str) or not rules.PROP_ID_RE.fullmatch(pid) or ptype not in ('select', 'multi_select'):
            continue
        existing = c.execute(
            'SELECT type, options FROM property_definitions WHERE workspace_id=%s AND id=%s' + suffix,
            (wid, pid),
        ).fetchone()
        if not existing:
            continue
        if existing['type'] != ptype:
            raise HTTPException(409, 'property_id_in_use')
        current_opts = [
            o for o in (existing['options'] if isinstance(existing['options'], list) else [])
            if isinstance(o, dict) and isinstance(o.get('value'), str)
        ]
        current_by_value = {o['value']: o for o in current_opts}
        current_order = {o['value']: idx for idx, o in enumerate(current_opts)}
        last_index = -1
        for opt in prop.get('options') or []:
            if not isinstance(opt, dict) or not isinstance(opt.get('value'), str):
                continue
            value = opt['value']
            if value not in current_by_value:
                continue
            if opt.get('color', 'gray') != current_by_value[value].get('color', 'gray'):
                raise HTTPException(409, 'option_catalog_mismatch')
            idx = current_order[value]
            if idx < last_index:
                raise HTTPException(409, 'option_catalog_mismatch')
            last_index = idx


def definition_exists(c, wid, pid) -> bool:
    return c.execute(
        'SELECT 1 FROM property_definitions WHERE workspace_id=%s AND id=%s',
        (wid, pid),
    ).fetchone() is not None


def assert_fresh_property_allowed(c, wid, pid, collection_id=None):
    """A new definition must not expose orphan keys anywhere in the workspace."""
    if definition_exists(c, wid, pid):
        return
    if c.execute(
        'SELECT 1 FROM note_properties WHERE workspace_id=%s AND properties ? %s LIMIT 1',
        (wid, pid),
    ).fetchone():
        raise HTTPException(409, 'property_id_in_use')
    row = c.execute(
        'SELECT 1 FROM collection_items WHERE workspace_id=%s AND note_id IS NULL '
        'AND values ? %s LIMIT 1',
        (wid, pid),
    ).fetchone()
    if row:
        raise HTTPException(409, 'property_id_in_use')


def assert_options_compatible_with_saved_views(c, wid, prop_id, options):
    """Reject a non-empty option set that invalidates any saved view filter."""
    values = {
        o.get('value') for o in (options or [])
        if isinstance(o, dict) and isinstance(o.get('value'), str)
    }
    if not values:
        return
    rows = c.execute(
        "SELECT views FROM collections WHERE workspace_id=%s AND jsonb_typeof(views)='array'",
        (wid,),
    ).fetchall()
    if any(rules.views_reference_unavailable_options(row['views'], prop_id, values)
           for row in rows):
        raise HTTPException(409, 'option_remap_required')


def sync_property_definitions(c, wid, props, previous_props=None, collection_id=None):
    """Register/merge validated collection fields into the workspace catalog."""
    changed_pids = set()
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        pname = prop.get('name') or pid
        raw_opts = prop.get('options') if isinstance(prop.get('options'), list) else []
        if not isinstance(pid, str) or not rules.PROP_ID_RE.fullmatch(pid) or ptype not in rules.PROP_TYPES:
            continue
        existing = c.execute(
            'SELECT name, type, options, rev FROM property_definitions WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, pid),
        ).fetchone()
        if not existing:
            assert_fresh_property_allowed(c, wid, pid, collection_id)
            initial_options = raw_opts if ptype in ('select', 'multi_select') else []
            if initial_options:
                assert_options_compatible_with_saved_views(c, wid, pid, initial_options)
            inserted = c.execute(
                """INSERT INTO property_definitions(workspace_id, id, name, type, options, rev)
                   VALUES(%s, %s, %s, %s, %s::jsonb, 1)
                   ON CONFLICT (workspace_id, id) DO NOTHING
                   RETURNING id, name, type, options, rev""",
                (wid, pid, pname, ptype,
                 json.dumps(initial_options, ensure_ascii=False)),
            ).fetchone()
            if inserted:
                continue
            existing = c.execute(
                'SELECT name, type, options, rev FROM property_definitions WHERE workspace_id=%s AND id=%s FOR UPDATE',
                (wid, pid),
            ).fetchone()
            if not existing:
                raise HTTPException(409, 'property_id_in_use')
        if existing['type'] != ptype:
            raise HTTPException(409, 'property_id_in_use')
        current_opts = [
            dict(o) for o in (existing['options'] if isinstance(existing['options'], list) else [])
            if isinstance(o, dict) and isinstance(o.get('value'), str)
        ]
        option_map = {o['value']: o for o in current_opts}
        ordered = [dict(o) for o in current_opts]
        added = False
        if ptype in ('select', 'multi_select'):
            for opt in raw_opts:
                if not isinstance(opt, dict) or not isinstance(opt.get('value'), str):
                    continue
                value = opt['value']
                if value not in option_map:
                    entry = {'value': value, 'color': opt.get('color', 'gray')}
                    option_map[value] = entry
                    ordered.append(entry)
                    added = True
        if len(ordered) > MAX_OPTIONS:
            raise HTTPException(409, 'option_limit_exceeded')
        if ptype not in ('select', 'multi_select'):
            ordered = []
        options_changed = added or not rules.json_equal(ordered, existing['options'])
        if ordered and ptype in ('select', 'multi_select') and options_changed:
            assert_options_compatible_with_saved_views(c, wid, pid, ordered)
        if options_changed:
            c.execute(
                'UPDATE property_definitions SET options=%s::jsonb, rev=rev+1, updated=now() '
                'WHERE workspace_id=%s AND id=%s',
                (json.dumps(ordered, ensure_ascii=False), wid, pid),
            )
            changed_pids.add(pid)
    for pid in changed_pids:
        c.execute(
            """UPDATE collections d SET rev=rev+1, updated=now()
               WHERE d.workspace_id=%s AND (%s::uuid IS NULL OR d.id<>%s::uuid)
                 AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.properties) p WHERE p->>'id'=%s)""",
            (wid, collection_id, collection_id, pid),
        )


def upsert_note_properties(c, wid, note_id, changes):
    """Merge validated changes (None deletes key). Returns (props, rev, changed)."""
    cur = c.execute(
        'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s FOR UPDATE',
        (wid, note_id),
    ).fetchone()
    if cur:
        props = dict(cur['properties']) if isinstance(cur['properties'], dict) else {}
        changed = False
        for k, v in (changes or {}).items():
            if v is None:
                if k in props:
                    props.pop(k, None)
                    changed = True
            else:
                if k not in props or not rules.json_equal(props[k], v):
                    props[k] = v
                    changed = True
        if not changed:
            return props, int(cur['rev']), False
        updated = c.execute(
            """UPDATE note_properties
               SET properties=%s::jsonb, rev=rev+1, updated=now()
               WHERE workspace_id=%s AND note_id=%s RETURNING properties, rev""",
            (json.dumps(props, ensure_ascii=False), wid, note_id),
        ).fetchone()
        return (dict(updated['properties']) if isinstance(updated['properties'], dict) else {}), int(updated['rev']), True
    initial = {k: v for k, v in (changes or {}).items() if v is not None}
    if not initial:
        return {}, 0, False
    inserted = c.execute(
        """INSERT INTO note_properties(workspace_id, note_id, properties, rev)
           VALUES(%s, %s, %s::jsonb, 1) RETURNING properties, rev""",
        (wid, note_id, json.dumps(initial, ensure_ascii=False)),
    ).fetchone()
    return (dict(inserted['properties']) if isinstance(inserted['properties'], dict) else {}), int(inserted['rev']), True


def bump_linked_collection_content_revs_many(c, wid, note_ids, exclude_collection_id=None):
    ids = sorted({str(n) for n in note_ids if n})
    if not ids:
        return
    if exclude_collection_id is not None:
        c.execute(
            """UPDATE collections d SET content_rev=d.content_rev+1, updated=now()
               WHERE d.workspace_id=%s AND d.id<>%s
                 AND EXISTS (SELECT 1 FROM collection_items r
                             WHERE r.collection_id=d.id AND r.workspace_id=d.workspace_id AND r.note_id=ANY(%s::uuid[]))""",
            (wid, exclude_collection_id, ids),
        )
    else:
        c.execute(
            """UPDATE collections d SET content_rev=d.content_rev+1, updated=now()
               WHERE d.workspace_id=%s
                 AND EXISTS (SELECT 1 FROM collection_items r
                             WHERE r.collection_id=d.id AND r.workspace_id=d.workspace_id AND r.note_id=ANY(%s::uuid[]))""",
            (wid, ids),
        )


def bump_linked_collection_content_revs(c, wid, note_id, exclude_collection_id=None):
    bump_linked_collection_content_revs_many(c, wid, [note_id], exclude_collection_id=exclude_collection_id)


def apply_note_metadata(c, wid, note_id, icon, cover):
    # New cover assignments are validated by cover_rules/cover_store before
    # reaching this helper; legacy text survives only as a trusted copy here.
    norm_icon = rules.normalize_note_icon(icon) if icon is not None else ''
    norm_cover = rules.normalize_note_cover(cover) if cover is not None else ''
    c.execute(
        'UPDATE notes SET icon=%s, cover=%s WHERE id=%s AND workspace_id=%s',
        (norm_icon, norm_cover, note_id, wid),
    )
    return norm_icon, norm_cover


def note_chain_restricted(c, wid, nid):
    seen = set()
    cursor = str(nid) if nid else None
    while cursor and cursor not in seen:
        seen.add(cursor)
        row = c.execute(
            'SELECT parent_id, restricted FROM notes WHERE id=%s AND workspace_id=%s',
            (cursor, wid),
        ).fetchone()
        if not row:
            break
        if row['restricted']:
            return True
        cursor = str(row['parent_id']) if row['parent_id'] else None
    return False


def prepare_schema_transition(c, cid, wid, old_props, new_props, option_remaps, *, lock,
                              writable_note_ids=None):
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    option_maps = commands.validate_option_remaps(option_remaps, old_props, new_props)
    writable = {str(x) for x in (writable_note_ids or set())}

    for pid in new_map:
        if pid not in old_map:
            assert_fresh_property_allowed(c, wid, pid, collection_id=cid)

    removed_ids = [pid for pid in old_map if pid not in new_map]
    for pid, old_prop in old_map.items():
        if pid not in new_map:
            continue
        new_prop = new_map[pid]
        if old_prop.get('type') != new_prop.get('type'):
            unlinked = c.execute(
                'SELECT 1 FROM collection_items r WHERE r.collection_id=%s AND r.workspace_id=%s '
                'AND r.note_id IS NULL AND r.values ? %s LIMIT 1',
                (cid, wid, pid),
            ).fetchone()
            linked = c.execute(
                '''SELECT 1 FROM collection_items r
                   JOIN note_properties np ON np.workspace_id=r.workspace_id AND np.note_id=r.note_id
                   WHERE r.collection_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                     AND np.properties ? %s LIMIT 1''',
                (cid, wid, pid),
            ).fetchone()
            if unlinked or linked:
                raise HTTPException(409, 'type_change_requires_remap')
            option_maps.pop(pid, None)

    effective_maps = {}
    for pid in sorted(set(old_map) & set(new_map)):
        old_prop = old_map[pid]
        new_prop = new_map[pid]
        if new_prop['type'] not in ('select', 'multi_select'):
            continue
        if old_prop.get('type') != new_prop.get('type'):
            continue
        mapping = option_maps.get(pid, {})
        if rules.option_set(old_prop) == rules.option_set(new_prop) and not mapping:
            continue
        effective_maps[pid] = mapping

    if effective_maps:
        restricted_linked = c.execute(
            '''SELECT 1 FROM collection_items r
               WHERE r.collection_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                 AND NOT (r.note_id = ANY(%s::uuid[]))
               LIMIT 1''',
            (cid, wid, sorted(writable)),
        ).fetchone()
        if restricted_linked:
            raise HTTPException(409, 'option_remap_required')

    unlinked_rewrites = []
    linked_rewrites = []
    unlinked_parts = []
    unlinked_params = []
    if removed_ids:
        unlinked_parts.append('(values ?| %s::text[])')
        unlinked_params.append(removed_ids)
    for pid, mapping in effective_maps.items():
        cond, cond_params = commands.option_rewrite_condition('values', pid, mapping, new_map[pid])
        if cond:
            unlinked_parts.append(cond)
            unlinked_params.extend(cond_params)
    if unlinked_parts:
        suffix = ' FOR UPDATE' if lock else ''
        candidates = c.execute(
            f'SELECT id, rev, values FROM collection_items '
            f'WHERE collection_id=%s AND workspace_id=%s AND note_id IS NULL AND ('
            + ' OR '.join(unlinked_parts) + f') ORDER BY id LIMIT 501{suffix}',
            [cid, wid] + unlinked_params,
        ).fetchall()
        if len(candidates) > MAX_REWRITE_ROWS:
            raise HTTPException(409, 'schema_rewrite_too_large')
        for row in candidates:
            values = row['values'] if isinstance(row['values'], dict) else {}
            rewritten = rules.rewrite_item_values(values, removed_ids, effective_maps, new_map)
            for pid, new_prop in ((p, new_map[p]) for p in effective_maps):
                if not commands.option_value_valid(new_prop, rewritten.get(pid)):
                    raise HTTPException(409, 'option_remap_required')
            if not rules.json_equal(rewritten, values):
                unlinked_rewrites.append({
                    'id': str(row['id']),
                    'rev': int(row['rev']),
                    'values': rewritten,
                })

    if effective_maps:
        linked_parts = []
        linked_params = []
        for pid, mapping in effective_maps.items():
            cond, cond_params = commands.option_rewrite_condition('np.properties', pid, mapping, new_map[pid])
            if cond:
                linked_parts.append(cond)
                linked_params.extend(cond_params)
        if linked_parts:
            linked_note_rows = c.execute(
                '''SELECT DISTINCT r.note_id
                   FROM collection_items r
                   JOIN note_properties np
                     ON np.workspace_id=r.workspace_id AND np.note_id=r.note_id
                   WHERE r.collection_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                     AND (''' + ' OR '.join(linked_parts) + ''')
                   ORDER BY r.note_id LIMIT 501''',
                [cid, wid] + linked_params,
            ).fetchall()
            linked_ids = [str(r['note_id']) for r in linked_note_rows]
            if len(linked_ids) + len(unlinked_rewrites) > MAX_REWRITE_ROWS:
                raise HTTPException(409, 'schema_rewrite_too_large')
            if linked_ids:
                if any(nid not in writable for nid in linked_ids):
                    raise HTTPException(409, 'option_remap_required')
                suffix = ' FOR UPDATE' if lock else ''
                np_rows = c.execute(
                    'SELECT note_id, rev, properties FROM note_properties '
                    f'WHERE workspace_id=%s AND note_id=ANY(%s::uuid[]) ORDER BY note_id{suffix}',
                    (wid, linked_ids),
                ).fetchall()
                for np_row in np_rows:
                    props = np_row['properties'] if isinstance(np_row['properties'], dict) else {}
                    rewritten = rules.rewrite_item_values(props, [], effective_maps, new_map)
                    for pid, new_prop in ((p, new_map[p]) for p in effective_maps):
                        if not commands.option_value_valid(new_prop, rewritten.get(pid)):
                            raise HTTPException(409, 'option_remap_required')
                    if not rules.json_equal(rewritten, props):
                        linked_rewrites.append({
                            'note_id': str(np_row['note_id']),
                            'rev': int(np_row['rev']),
                            'properties': rewritten,
                        })
    if len(unlinked_rewrites) + len(linked_rewrites) > MAX_REWRITE_ROWS:
        raise HTTPException(409, 'schema_rewrite_too_large')
    return {
        'removed_ids': removed_ids,
        'option_maps': effective_maps,
        'rewrite_rows': unlinked_rewrites,
        'rewrite_notes': linked_rewrites,
    }
