"""Workspace property catalog and global note-property REST endpoints."""
import json

from fastapi import Depends, HTTPException

from . import collection_store, property_store, workspace_api
from .domain import collection_rules as rules
from .infra.storage import db
from .workspace_api import identifier, mutation

PROP_ID_RE = rules.PROP_ID_RE


def _definition(row):
    return rules.format_definition(row)


def register_properties_api(app, current, write_guard):
    @app.get('/api/properties')
    def list_properties(row=Depends(current)):
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            scope.member(c)
            rows = c.execute(
                'SELECT id, name, type, options, rev FROM property_definitions '
                'WHERE workspace_id=%s ORDER BY name, id',
                (wid,),
            ).fetchall()
        return [_definition(r) for r in rows]

    @app.post('/api/properties')
    def create_property(body: dict, row=Depends(write_guard)):
        if not isinstance(body, dict) or set(body.keys()) - {'id', 'name', 'type', 'options'}:
            raise ValueError('Invalid property payload')
        rules.reject_nul(body)
        if body.get('type') not in ('select', 'multi_select') and body.get('options') is not None:
            raise ValueError('Options are only supported for select fields')
        prop = rules.validate_properties([body])[0]
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            existing = c.execute(
                'SELECT id FROM property_definitions WHERE workspace_id=%s AND id=%s',
                (wid, prop['id']),
            ).fetchone()
            if existing:
                raise HTTPException(409, 'property_id_in_use')
            property_store.assert_fresh_property_allowed(c, wid, prop['id'])
            rec = c.execute(
                """INSERT INTO property_definitions(workspace_id, id, name, type, options, rev)
                   VALUES(%s, %s, %s, %s, %s::jsonb, 1)
                   ON CONFLICT (workspace_id, id) DO NOTHING
                   RETURNING id, name, type, options, rev""",
                (wid, prop['id'], prop['name'], prop['type'],
                 json.dumps(prop.get('options', []), ensure_ascii=False)),
            ).fetchone()
            if not rec:
                raise HTTPException(409, 'property_id_in_use')
        return _definition(rec)

    @app.put('/api/properties/{prop_id}')
    def update_property(prop_id: str, body: dict, row=Depends(write_guard)):
        if not isinstance(prop_id, str) or not PROP_ID_RE.fullmatch(prop_id):
            raise ValueError('Invalid property id')
        if not isinstance(body, dict) or set(body.keys()) - {'name', 'options', 'expected_rev'}:
            raise ValueError('Invalid property update payload')
        rules.reject_nul(body)
        expected_rev = rules.require_rev(body, 'expected_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT id, name, type, options, rev FROM property_definitions '
                'WHERE workspace_id=%s AND id=%s FOR UPDATE',
                (wid, prop_id),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Property not found')
            if int(cur['rev']) != expected_rev:
                raise HTTPException(409, 'definition_changed')
            if cur['type'] not in ('select', 'multi_select') and 'options' in body and body.get('options') is not None:
                raise ValueError('Options are only supported for select fields')
            candidate = {
                'id': prop_id,
                'name': body.get('name', cur['name']),
                'type': cur['type'],
            }
            if cur['type'] in ('select', 'multi_select'):
                candidate['options'] = body.get(
                    'options', cur['options'] if isinstance(cur['options'], list) else [])
            validated = rules.validate_properties([candidate])[0]
            new_options = validated.get('options', [])
            old_options = cur['options'] if isinstance(cur['options'], list) else []
            old_values = {
                o.get('value') for o in old_options if isinstance(o, dict) and isinstance(o.get('value'), str)
            }
            new_values = {
                o.get('value') for o in new_options if isinstance(o, dict) and isinstance(o.get('value'), str)
            }
            removed = old_values - new_values
            if removed:
                # Owner-only global removal; authorize before probing any values.
                scope.admin(c)
                removed_list = sorted(removed)
                view_rows = c.execute(
                    "SELECT views FROM collections WHERE workspace_id=%s "
                    "AND jsonb_typeof(views)='array'",
                    (wid,),
                ).fetchall()
                if any(
                    rules.views_reference_options(row['views'], prop_id, removed_list)
                    for row in view_rows
                ):
                    raise HTTPException(409, 'option_remap_required')
                used_notes = c.execute(
                    '''SELECT 1 FROM note_properties np
                       WHERE np.workspace_id=%s AND (
                         (jsonb_typeof(np.properties->%s)='string' AND np.properties->>%s = ANY(%s::text[]))
                         OR (jsonb_typeof(np.properties->%s)='array' AND EXISTS (
                           SELECT 1 FROM jsonb_array_elements_text(np.properties->%s) e WHERE e = ANY(%s::text[])
                         ))
                       ) LIMIT 1''',
                    (wid, prop_id, prop_id, removed_list, prop_id, prop_id, removed_list),
                ).fetchone()
                used_items = c.execute(
                    '''SELECT 1 FROM collection_items r
                       WHERE r.workspace_id=%s AND r.note_id IS NULL AND (
                         (jsonb_typeof(r.values->%s)='string' AND r.values->>%s = ANY(%s::text[]))
                         OR (jsonb_typeof(r.values->%s)='array' AND EXISTS (
                           SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])
                         ))
                       ) LIMIT 1''',
                    (wid, prop_id, prop_id, removed_list, prop_id, prop_id, removed_list),
                ).fetchone()
                if used_notes or used_items:
                    raise HTTPException(409, 'option_remap_required')
            if new_values and new_values != old_values:
                property_store.assert_options_compatible_with_saved_views(
                    c, wid, prop_id, new_options)
            options_changed = not rules.json_equal(new_options, old_options)
            if validated['name'] == cur['name'] and not options_changed:
                return _definition(cur)
            rec = c.execute(
                '''UPDATE property_definitions
                   SET name=%s, options=%s::jsonb, rev=rev+1, updated=now()
                   WHERE workspace_id=%s AND id=%s RETURNING id, name, type, options, rev''',
                (validated['name'],
                 json.dumps(validated.get('options', []) if cur['type'] in ('select', 'multi_select') else [], ensure_ascii=False),
                 wid, prop_id),
            ).fetchone()
            if options_changed:
                c.execute(
                    '''UPDATE collections d SET rev=rev+1, updated=now()
                       WHERE d.workspace_id=%s
                         AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.properties) p WHERE p->>'id'=%s)''',
                    (wid, prop_id),
                )
        return _definition(rec)

    @app.get('/api/notes/{note_id}/properties')
    def get_note_properties(note_id: str, row=Depends(current)):
        nid = identifier(note_id)
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.member(c)
            readable = collection_store.readable_note_ids(scope, c)
            if nid not in readable:
                raise HTTPException(404, 'Note not found')
            exists = c.execute(
                'SELECT id FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (nid, wid),
            ).fetchone()
            if not exists:
                raise HTTPException(404, 'Note not found')
            np_row = c.execute(
                'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s',
                (wid, nid),
            ).fetchone()
            def_rows = c.execute(
                'SELECT id, name, type, options, rev FROM property_definitions '
                'WHERE workspace_id=%s ORDER BY name, id',
                (wid,),
            ).fetchall()
            collection_rows = c.execute(
                '''SELECT d.id, d.name, d.icon, d.rev AS collection_rev, d.content_rev, d.properties,
                          r.id AS item_id, r.rev AS item_rev
                   FROM collection_items r
                   JOIN collections d ON d.id=r.collection_id AND d.workspace_id=r.workspace_id
                   WHERE r.workspace_id=%s AND r.note_id=%s
                   ORDER BY d.name, d.id''',
                (wid, nid),
            ).fetchall()
            catalog = {r['id']: r for r in def_rows}
            props = dict(np_row['properties']) if np_row and isinstance(np_row['properties'], dict) else {}
            rev = int(np_row['rev']) if np_row else 0
            definitions = [_definition(r) for r in def_rows]
            collections = [
                {
                    'id': str(d['id']),
                    'name': d['name'],
                    'icon': d['icon'],
                    'collection_rev': int(d['collection_rev']),
                    'content_rev': int(d['content_rev']),
                    'item_id': str(d['item_id']),
                    'item_rev': int(d['item_rev']),
                    'properties': property_store.canonical_properties(
                        c, wid, d['properties'] if isinstance(d['properties'], list) else [], catalog),
                }
                for d in collection_rows
            ]
        return {
            'note_id': nid,
            'properties_rev': rev,
            'properties': props,
            'definitions': definitions,
            'collections': collections,
        }

    @app.put('/api/notes/{note_id}/properties')
    def update_note_properties(note_id: str, body: dict, row=Depends(write_guard)):
        nid = identifier(note_id)
        if not isinstance(body, dict) or set(body.keys()) - {'properties', 'expected_rev'}:
            raise ValueError('Invalid note properties payload')
        rules.reject_nul(body)
        patch = body.get('properties')
        if not isinstance(patch, dict):
            raise ValueError('properties must be an object')
        if 'expected_rev' not in body:
            raise ValueError('Invalid expected_rev')
        expected_rev = rules.property_rev(body.get('expected_rev'), 'expected_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.member(c)
            scope.require(nid, 'write', c)
            note = c.execute(
                'SELECT id FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                (nid, wid),
            ).fetchone()
            if not note:
                raise HTTPException(404, 'Note not found')
            cur_np = c.execute(
                'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s FOR UPDATE',
                (wid, nid),
            ).fetchone()
            actual_rev = int(cur_np['rev']) if cur_np else 0
            if actual_rev != expected_rev:
                raise HTTPException(409, 'properties_changed')
            current_props = dict(cur_np['properties']) if cur_np and isinstance(cur_np['properties'], dict) else {}
            def_rows = c.execute(
                'SELECT id, name, type, options, rev FROM property_definitions WHERE workspace_id=%s',
                (wid,),
            ).fetchall()
            defs = [_definition(r) for r in def_rows]
            changes = rules.validate_item_patch(patch, defs, existing_values=current_props)
            next_props, next_rev, changed = property_store.upsert_note_properties(c, wid, nid, changes)
            if changed:
                property_store.bump_linked_collection_content_revs(c, wid, nid)
        return {
            'note_id': nid,
            'properties_rev': next_rev,
            'properties': next_props,
            'changed': changed,
        }
