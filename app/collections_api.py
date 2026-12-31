"""Collection and item REST contract; thin HTTP adapters over collection_writes/store.

Query requests accept an optional ``summaries`` list of
``{"property_id": str, "op": "sum"|"avg"|"populated_count"|"none"}`` entries.
When absent the query response shape is unchanged; when present it adds
``summaries: {"filtered": [...], "groups": [{"key", "summaries": [...]}]}``.
Each summary entry is ``{"property_id", "op", "value", "populated_count"}``:
``populated_count`` is a JSON integer; ``sum`` and ``avg`` values are canonical
plain fixed-point decimal strings (exact terminating values within 4096 digits,
repeating averages rounded to 34 significant digits with ROUND_HALF_EVEN), or
``null`` when no finite numeric cells are populated. ``populated_count`` op
returns the exact count as its integer ``value``.
"""
import base64
import json

from fastapi import Depends, HTTPException

from . import collection_store, collection_writes, property_store
from .domain import collection_rules as rules
from .infra.storage import db
from .workspace_api import identifier


def _require_query_tokens(body, collection_row, lang):
    present_rev = 'expected_collection_rev' in body
    present_content = 'expected_content_rev' in body
    if present_rev != present_content:
        raise ValueError('expected_collection_rev and expected_content_rev are required together')
    if present_rev:
        rules.strict_rev(body.get('expected_collection_rev'), 'expected_collection_rev')
        rules.strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
    required = False
    if body.get('page', 1) > 1:
        required = True
    if 'group_key' in body:
        required = True
    if 'group_by' in body:
        if body.get('group_by') is not None:
            required = True
    if body.get('date_from') is not None or body.get('date_to') is not None:
        required = True
    if body.get('undated_only') is True:
        required = True
    views, default_view_id, default_kind = rules.effective_views(collection_row, lang)
    selected_kind = default_kind
    selected_group = None
    if body.get('view_id') is not None:
        view_id = body.get('view_id')
        if not isinstance(view_id, str):
            raise ValueError('Invalid view_id')
        view = next((v for v in views if isinstance(v, dict) and v.get('id') == view_id), None)
        if view is None:
            raise ValueError('Unknown view')
        selected_kind = view.get('kind')
        selected_group = view.get('group_by')
        if 'group_by' not in body and selected_group is not None:
            required = True
    if selected_kind == 'calendar':
        required = True
    if not present_rev and required:
        raise ValueError('expected_collection_rev and expected_content_rev are required for this query')


def register_collections_api(app, current, write_guard):
    @app.get('/api/collections')
    def list_collections(row=Depends(current), limit: int = 100, offset: int = 0, lang: str = 'ko'):
        limit = rules.strict_int(limit, 'limit', minimum=1, maximum=100)
        offset = rules.strict_int(offset, 'offset', minimum=0, maximum=1_000_000)
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, scope.principal.user_id),
            ).fetchone():
                return {'collections': [], 'has_more': False, 'next_offset': None}
            readable = sorted(collection_store.readable_note_ids(scope, c))
            catalog = property_store.catalog_defs(c, wid)
            rows = c.execute(
                """SELECT d.*,
                   (SELECT count(*) FROM collection_items r
                    LEFT JOIN notes n ON n.id=r.note_id AND n.workspace_id=r.workspace_id AND NOT n.deleted
                    WHERE r.collection_id=d.id AND r.workspace_id=d.workspace_id
                      AND (r.note_id IS NULL OR (n.id IS NOT NULL AND r.note_id=ANY(%s::uuid[])))) AS item_count,
                   (SELECT count(*) FROM collection_items r
                    JOIN notes n ON n.id=r.note_id AND n.workspace_id=r.workspace_id AND NOT n.deleted
                    WHERE r.collection_id=d.id AND r.workspace_id=d.workspace_id
                      AND r.note_id IS NOT NULL AND r.note_id=ANY(%s::uuid[])) AS document_count
                   FROM collections d
                   WHERE d.workspace_id=%s
                   ORDER BY d.updated DESC, d.name, d.id LIMIT %s OFFSET %s""",
                (readable, readable, wid, limit + 1, offset),
            ).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            out = []
            for r in rows:
                copy = dict(r)
                copy['properties'] = property_store.canonical_properties(
                    c, wid, copy['properties'] if isinstance(copy['properties'], list) else [], catalog)
                out.append(rules.format_collection(
                    copy, copy['item_count'], copy['document_count'], lang))
        return {
            'collections': out,
            'has_more': has_more,
            'next_offset': offset + limit if has_more else None,
        }

    @app.post('/api/collections')
    def create_collection(body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.create_collection(scope, body)

    @app.get('/api/collections/{collection_id}')
    def get_collection(collection_id: str, row=Depends(current), lang: str = 'ko'):
        cid = identifier(collection_id)
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.member(c)
            row_data = c.execute(
                'SELECT * FROM collections WHERE id=%s AND workspace_id=%s',
                (cid, wid),
            ).fetchone()
            if not row_data:
                raise HTTPException(404, 'Collection not found')
            copy = dict(row_data)
            copy['properties'] = property_store.canonical_properties(
                c, wid, copy['properties'] if isinstance(copy['properties'], list) else [])
            readable = collection_store.readable_note_ids(scope, c)
            item_count, document_count = collection_store.count_visible(c, cid, wid, readable)
            out = rules.format_collection(copy, item_count, document_count, lang)
        return {'collection': out}

    @app.put('/api/collections/{collection_id}')
    def update_collection(collection_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.update_collection(scope, collection_id, body)

    @app.delete('/api/collections/{collection_id}')
    def delete_collection(collection_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.delete_collection(scope, collection_id, body)

    @app.post('/api/collections/{collection_id}/query')
    def query_collection(collection_id: str, body: dict, row=Depends(write_guard)):
        cid = identifier(collection_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid query payload')
        rules.reject_nul(body)
        allowed = {
            'view_id', 'page', 'limit', 'q', 'filters', 'filter_match', 'sorts',
            'group_by', 'group_key', 'date_property_id', 'date_from', 'date_to',
            'undated_only', 'expected_collection_rev', 'expected_content_rev', 'lang',
            'summaries',
        }
        if set(body.keys()) - allowed:
            raise ValueError('Unknown query field')
        page = rules.strict_int(body.get('page', 1), 'page', minimum=1)
        limit = rules.strict_int(body.get('limit', 50), 'limit', minimum=1, maximum=500)
        lang = body.get('lang', 'ko')
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        filter_match = body.get('filter_match')
        if filter_match is not None and filter_match not in ('and', 'or'):
            raise ValueError('Invalid filter_match')
        undated_only = body.get('undated_only', False)
        if type(undated_only) is not bool:
            raise ValueError('undated_only must be a boolean')
        scope = row['scope']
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
            _require_query_tokens(body, drow, lang)
            if 'expected_collection_rev' in body:
                if int(drow['rev']) != body['expected_collection_rev']:
                    raise HTTPException(409, 'collection_changed')
                if int(drow['content_rev']) != body['expected_content_rev']:
                    raise HTTPException(409, 'content_changed')
            dcopy = dict(drow)
            dcopy['properties'] = property_store.canonical_properties(
                c, wid, dcopy['properties'] if isinstance(dcopy['properties'], list) else [])
            group_key = body['group_key'] if 'group_key' in body else rules.UNSET
            group_by = body['group_by'] if 'group_by' in body else rules.UNSET
            result = collection_store.run_collection_query(
                c, scope, dcopy,
                view_id=body.get('view_id'),
                q=body.get('q'),
                filters=body.get('filters'),
                filter_match=filter_match,
                sorts=body.get('sorts'),
                group_by=group_by,
                group_key=group_key,
                date_property_id=body.get('date_property_id'),
                date_from=body.get('date_from'),
                date_to=body.get('date_to'),
                undated_only=undated_only,
                limit=limit,
                offset=(page - 1) * limit,
                lang=lang,
                summaries=body.get('summaries'),
            )
            readable = collection_store.readable_note_ids(scope, c)
            props = result['properties']
            collection = rules.format_collection(
                dcopy, result['item_count'], result['document_count'], lang)
            items = [rules.format_item(r, props, readable) for r in result['items']]
        payload = {
            'collection': collection,
            'items': items,
            'page': page,
            'page_size': limit,
            'item_count': result['item_count'],
            'document_count': result['document_count'],
            'matched_count': result['matched_count'],
            'has_more': result['has_more'],
            'group_totals': result['group_totals'],
            'rev': result['rev'],
            'content_rev': result['content_rev'],
        }
        if 'summaries' in result:
            payload['summaries'] = result['summaries']
        return payload

    @app.post('/api/collections/{collection_id}/items')
    def create_item(collection_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.create_item(scope, collection_id, body)

    @app.put('/api/collections/{collection_id}/items/{item_id}')
    def update_item(collection_id: str, item_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.update_item(scope, collection_id, item_id, body)

    @app.delete('/api/collections/{collection_id}/items/{item_id}')
    def delete_item(collection_id: str, item_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.delete_item(scope, collection_id, item_id, body)

    @app.post('/api/collections/{collection_id}/items/{item_id}/duplicate')
    def duplicate_item(collection_id: str, item_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.duplicate_item(scope, collection_id, item_id, body)

    @app.post('/api/collections/{collection_id}/items/{item_id}/open-document')
    def open_document(collection_id: str, item_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.open_document(scope, collection_id, item_id, body)

    @app.get('/api/collections/{collection_id}/attach-candidates')
    def attach_candidates(collection_id: str, row=Depends(current), q: str = None,
                          cursor: str = None, limit: int = 50, ids: str = None):
        cid = identifier(collection_id)
        limit = rules.strict_int(limit, 'limit', minimum=1, maximum=100)
        if q is not None and q != '':
            q = rules.plain_text(q, maximum=240, label='query')
        else:
            q = None
        selected_ids = None
        if ids is not None:
            if not isinstance(ids, str):
                raise ValueError('Invalid ids')
            if cursor is not None:
                raise ValueError('ids cannot be combined with cursor')
            raw_ids = ids.split(',')
            if not 1 <= len(raw_ids) <= 100:
                raise ValueError('ids must contain 1-100 UUIDs')
            selected_ids = []
            seen_ids = set()
            for raw_id in raw_ids:
                try:
                    nid = identifier(raw_id)
                except Exception:
                    raise ValueError('Invalid ids') from None
                if nid not in seen_ids:
                    seen_ids.add(nid)
                    selected_ids.append(nid)
        cursor_title = cursor_id = None
        if cursor is not None:
            if not isinstance(cursor, str) or not cursor or len(cursor) > 1024:
                raise ValueError('Invalid cursor')
            try:
                raw = base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4))
                decoded = json.loads(raw.decode('utf-8'))
            except Exception:
                raise ValueError('Invalid cursor') from None
            if (not isinstance(decoded, list) or len(decoded) != 2
                    or not isinstance(decoded[0], str) or not isinstance(decoded[1], str)):
                raise ValueError('Invalid cursor')
            cursor_title = decoded[0]
            try:
                cursor_id = identifier(decoded[1])
            except Exception:
                raise ValueError('Invalid cursor') from None
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, scope.principal.user_id),
            ).fetchone():
                raise HTTPException(404, 'Collection not found')
            if not c.execute(
                'SELECT 1 FROM collections WHERE id=%s AND workspace_id=%s',
                (cid, wid),
            ).fetchone():
                raise HTTPException(404, 'Collection not found')
            readable = collection_store.readable_note_ids(scope, c)
            if not readable:
                return {'items': [], 'next_cursor': None, 'has_more': False}
            base_sql = '''SELECT n.id, n.title, n.icon,
                            EXISTS(SELECT 1 FROM collection_items r
                                   WHERE r.collection_id=%s AND r.workspace_id=%s AND r.note_id=n.id) AS already_linked
                     FROM notes n
                     WHERE n.workspace_id=%s AND NOT n.deleted AND n.id=ANY(%s::uuid[])'''
            if selected_ids is not None:
                chosen = [nid for nid in selected_ids if nid in readable]
                if not chosen:
                    return {'items': [], 'next_cursor': None, 'has_more': False}
                rows = c.execute(
                    base_sql + ' ORDER BY n.title COLLATE "C" ASC, n.id ASC',
                    (cid, wid, wid, chosen),
                ).fetchall()
                return {
                    'items': [
                        {
                            'id': str(r['id']),
                            'title': r['title'],
                            'icon': r['icon'],
                            'already_linked': bool(r['already_linked']),
                        }
                        for r in rows
                    ],
                    'next_cursor': None,
                    'has_more': False,
                }
            sql = base_sql
            params = [cid, wid, wid, sorted(readable)]
            if q:
                sql += " AND strpos(lower(n.title), lower(%s)) > 0"
                params.append(q)
            if cursor_title is not None:
                sql += " AND (n.title COLLATE \"C\" > (%s COLLATE \"C\") OR (n.title COLLATE \"C\" = (%s COLLATE \"C\") AND n.id > %s::uuid))"
                params.extend([cursor_title, cursor_title, cursor_id])
            sql += " ORDER BY n.title COLLATE \"C\" ASC, n.id ASC LIMIT %s"
            params.append(limit + 1)
            rows = c.execute(sql, params).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        items = [
            {
                'id': str(r['id']),
                'title': r['title'],
                'icon': r['icon'],
                'already_linked': bool(r['already_linked']),
            }
            for r in rows
        ]
        next_cursor = None
        if has_more and rows:
            payload = json.dumps([rows[-1]['title'], str(rows[-1]['id'])], ensure_ascii=False, separators=(',', ':'))
            next_cursor = base64.urlsafe_b64encode(payload.encode('utf-8')).decode('ascii').rstrip('=')
        return {'items': items, 'next_cursor': next_cursor, 'has_more': has_more}

    @app.post('/api/collections/{collection_id}/attach-notes')
    def attach_notes(collection_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        return collection_writes.attach_notes(scope, collection_id, body)
