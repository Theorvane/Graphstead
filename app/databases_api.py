"""Notion-style Databases & Multi-View backend (Table / Board / Gallery / List)."""
import json
import re
import uuid

from fastapi import Depends, HTTPException

from .infra.storage import db
from .store import save as save_note
from .workspace_api import identifier, mutation
from .workspace_migration import POLICY_LOCK

PROP_TYPES = {'text', 'select', 'multi_select', 'number', 'date', 'checkbox', 'url'}
VIEW_TYPES = {'table', 'board', 'gallery', 'list'}
COLORS = {'gray', 'blue', 'green', 'yellow', 'red', 'purple', 'pink', 'orange'}
PROP_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,47}$')

STARTER_TEMPLATES = {
    'tasks': {
        'icon': 'i:check',
        'default_view': 'board',
        'properties': [
            {
                'id': 'status',
                'name': '상태',
                'type': 'select',
                'options': [
                    {'value': '할 일', 'color': 'gray'},
                    {'value': '진행 중', 'color': 'blue'},
                    {'value': '완료', 'color': 'green'},
                ],
            },
            {
                'id': 'priority',
                'name': '우선순위',
                'type': 'select',
                'options': [
                    {'value': '높음', 'color': 'red'},
                    {'value': '보통', 'color': 'yellow'},
                    {'value': '낮음', 'color': 'gray'},
                ],
            },
            {'id': 'due', 'name': '마감일', 'type': 'date'},
            {'id': 'owner', 'name': '담당자', 'type': 'text'},
            {'id': 'done', 'name': '완료', 'type': 'checkbox'},
        ],
        'sample_rows': [
            {'title': 'LLM Wiki 아키텍처 정리', 'icon': 'i:sense', 'values': {'status': '진행 중', 'priority': '높음', 'done': False}},
            {'title': 'MCP 도구 권한 점검', 'icon': 'i:lock', 'values': {'status': '할 일', 'priority': '보통', 'done': False}},
            {'title': '첫 지식 베이스 세팅', 'icon': 'i:spark', 'values': {'status': '완료', 'priority': '낮음', 'done': True}},
        ],
    },
    'wiki_hub': {
        'icon': 'i:book',
        'default_view': 'gallery',
        'properties': [
            {
                'id': 'category',
                'name': '분류',
                'type': 'select',
                'options': [
                    {'value': '개념', 'color': 'purple'},
                    {'value': '가이드', 'color': 'blue'},
                    {'value': '레퍼런스', 'color': 'green'},
                    {'value': '아이디어', 'color': 'orange'},
                ],
            },
            {
                'id': 'status',
                'name': '검토 상태',
                'type': 'select',
                'options': [
                    {'value': '초안', 'color': 'gray'},
                    {'value': '검토 중', 'color': 'yellow'},
                    {'value': '확정', 'color': 'green'},
                ],
            },
            {'id': 'tags', 'name': '태그', 'type': 'multi_select', 'options': [{'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'source', 'name': '출처 URL', 'type': 'url'},
        ],
        'sample_rows': [
            {'title': 'Graphstead RAG 파이프라인 개요', 'icon': 'i:spark', 'cover': 'gradient-ocean', 'values': {'category': '가이드', 'status': '확정', 'tags': ['RAG', 'Wiki']}},
            {'title': '지식 그래프 설계 원칙', 'icon': 'i:links', 'cover': 'gradient-aurora', 'values': {'category': '개념', 'status': '검토 중', 'tags': ['Wiki']}},
        ],
    },
    'blank': {
        'icon': 'i:table',
        'default_view': 'table',
        'properties': [
            {
                'id': 'status',
                'name': '상태',
                'type': 'select',
                'options': [
                    {'value': '시작 전', 'color': 'gray'},
                    {'value': '진행 중', 'color': 'blue'},
                    {'value': '완료', 'color': 'green'},
                ],
            },
            {'id': 'tags', 'name': '태그', 'type': 'multi_select', 'options': []},
            {'id': 'notes', 'name': '메모', 'type': 'text'},
        ],
        'sample_rows': [],
    },
}


def migrate_databases(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS workspace_databases(
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name text NOT NULL,
        icon text NOT NULL DEFAULT 'i:table',
        description text NOT NULL DEFAULT '',
        properties jsonb NOT NULL DEFAULT '[]'::jsonb,
        default_view text NOT NULL DEFAULT 'table' CHECK(default_view IN ('table','board','gallery','list')),
        created_by uuid REFERENCES app_users(id),
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS workspace_databases_ws_idx ON workspace_databases(workspace_id);

      CREATE TABLE IF NOT EXISTS database_rows(
        id uuid PRIMARY KEY,
        database_id uuid NOT NULL REFERENCES workspace_databases(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        note_id uuid REFERENCES notes(id) ON DELETE SET NULL,
        title text NOT NULL,
        icon text NOT NULL DEFAULT '',
        cover text NOT NULL DEFAULT '',
        values jsonb NOT NULL DEFAULT '{}'::jsonb,
        position int NOT NULL DEFAULT 0,
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS database_rows_db_idx ON database_rows(database_id, position, created);
    """)


def reject_nul(value):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.keys())
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, str) and '\x00' in item:
            raise ValueError('Invalid character in database input')


def validate_properties(props) -> list[dict]:
    if not isinstance(props, list) or len(props) > 30:
        raise ValueError('Properties must be a list of at most 30 fields')
    seen = set()
    clean = []
    for raw in props:
        if not isinstance(raw, dict):
            raise ValueError('Invalid property schema')
        pid = str(raw.get('id', '')).strip().lower()
        if not PROP_ID_RE.fullmatch(pid) or pid in seen:
            raise ValueError(f'Invalid or duplicate property id: {pid}')
        seen.add(pid)
        pname = str(raw.get('name', '')).strip()
        if not 1 <= len(pname) <= 60:
            raise ValueError('Property name requires 1–60 characters')
        ptype = raw.get('type', 'text')
        if ptype not in PROP_TYPES:
            raise ValueError(f'Unsupported property type: {ptype}')
        entry = {'id': pid, 'name': pname, 'type': ptype}
        if ptype in {'select', 'multi_select'}:
            opts_in = raw.get('options', [])
            if not isinstance(opts_in, list) or len(opts_in) > 40:
                raise ValueError('Select options must be a bounded list')
            opts = []
            opt_seen = set()
            for o in opts_in:
                if not isinstance(o, dict):
                    continue
                val = str(o.get('value', '')).strip()[:60]
                if not val or val in opt_seen:
                    continue
                opt_seen.add(val)
                col = o.get('color', 'gray')
                if col not in COLORS:
                    col = 'gray'
                opts.append({'value': val, 'color': col})
            entry['options'] = opts
        clean.append(entry)
    return clean


def validate_row_values(values, properties: list[dict]) -> dict:
    if values is None:
        return {}
    if not isinstance(values, dict):
        raise ValueError('Row values must be an object')
    by_id = {p['id']: p for p in properties}
    clean = {}
    for k, v in values.items():
        if k not in by_id:
            continue
        ptype = by_id[k]['type']
        if v is None or v == '':
            continue
        if ptype == 'checkbox':
            clean[k] = bool(v)
        elif ptype == 'number':
            try:
                clean[k] = float(v) if '.' in str(v) else int(v)
            except (ValueError, TypeError):
                continue
        elif ptype == 'multi_select':
            if isinstance(v, list):
                clean[k] = [str(item).strip()[:60] for item in v[:20] if str(item).strip()]
        else:
            clean[k] = str(v).strip()[:300]
    return clean


def _format_db(row: dict, row_count: int | None = None) -> dict:
    out = {
        'id': str(row['id']),
        'workspace_id': str(row['workspace_id']),
        'name': row['name'],
        'icon': row['icon'],
        'description': row['description'],
        'properties': row['properties'] if isinstance(row['properties'], list) else [],
        'default_view': row['default_view'],
        'created': row['created'],
        'updated': row['updated'],
    }
    if row_count is not None:
        out['row_count'] = int(row_count)
    return out


def _format_row(row: dict) -> dict:
    return {
        'id': str(row['id']),
        'database_id': str(row['database_id']),
        'note_id': str(row['note_id']) if row['note_id'] else None,
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'values': row['values'] if isinstance(row['values'], dict) else {},
        'position': int(row['position']),
        'created': row['created'],
        'updated': row['updated'],
    }


def register_databases_api(app, current, write_guard):
    @app.get('/api/databases')
    def list_databases(row=Depends(current)):
        wid = row['scope'].principal.workspace_id
        with db() as c:
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, row['scope'].principal.user_id),
            ).fetchone():
                return []
            rows = c.execute(
                """SELECT d.*, (SELECT count(*) FROM database_rows r WHERE r.database_id=d.id) AS row_count
                   FROM workspace_databases d
                   WHERE d.workspace_id=%s
                   ORDER BY d.updated DESC, d.name LIMIT 100""",
                (wid,),
            ).fetchall()
        return [_format_db(r, r['row_count']) for r in rows]

    @app.post('/api/databases')
    def create_database(body: dict, row=Depends(write_guard)):
        reject_nul(body)
        if not isinstance(body, dict):
            raise ValueError('Invalid database payload')
        scope = row['scope']
        wid = scope.principal.workspace_id
        name = str(body.get('name', '') or '').strip()
        if not 1 <= len(name) <= 100:
            raise ValueError('Database name requires 1–100 characters')
        template_key = body.get('template', 'tasks')
        tpl = STARTER_TEMPLATES.get(template_key, STARTER_TEMPLATES['blank'])
        icon = str(body.get('icon') or tpl['icon'])[:16]
        description = str(body.get('description', '') or '').strip()[:300]
        default_view = body.get('default_view') or tpl['default_view']
        if default_view not in VIEW_TYPES:
            raise ValueError('Invalid default_view')
        properties = validate_properties(body.get('properties', tpl['properties']))
        did = str(uuid.uuid4())
        with mutation(scope, False) as c:
            scope.can_create(c)
            rec = c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,icon,description,properties,default_view,created_by)
                   VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s) RETURNING *""",
                (did, wid, name, icon, description, json.dumps(properties, ensure_ascii=False), default_view, scope.principal.user_id),
            ).fetchone()
            sample_rows = tpl.get('sample_rows', []) if body.get('seed_samples', True) else []
            for idx, sample in enumerate(sample_rows):
                rid = str(uuid.uuid4())
                vals = validate_row_values(sample.get('values', {}), properties)
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                    (rid, did, wid, sample['title'], sample.get('icon', ''), sample.get('cover', ''), json.dumps(vals, ensure_ascii=False), idx),
                )
        return _format_db(rec, len(sample_rows))

    @app.get('/api/databases/{db_id}')
    def get_database(db_id: str, page: int = 1, row=Depends(current)):
        did = identifier(db_id)
        wid = row['scope'].principal.workspace_id
        with db() as c:
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, row['scope'].principal.user_id),
            ).fetchone():
                raise HTTPException(404, 'Database not found')
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            count = c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                              (did, wid)).fetchone()['n']
            page = min(max(1, page), max(1, (count + 499) // 500))
            items = c.execute(
                '''SELECT * FROM database_rows WHERE database_id=%s AND workspace_id=%s
                   ORDER BY position, created, id LIMIT 500 OFFSET %s''',
                (did, wid, (page-1)*500),
            ).fetchall()
        return {'database': _format_db(drow, count), 'rows': [_format_row(r) for r in items], 'page': page}

    @app.put('/api/databases/{db_id}')
    def update_database(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid database update payload')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Database not found')
            next_name = cur['name'] if 'name' not in body else str(body['name'] or '').strip()
            if not 1 <= len(next_name) <= 100:
                raise ValueError('Database name requires 1–100 characters')
            next_icon = cur['icon'] if 'icon' not in body else str(body['icon'] or '')[:16]
            next_desc = cur['description'] if 'description' not in body else str(body['description'] or '').strip()[:300]
            next_view = cur['default_view'] if 'default_view' not in body else body['default_view']
            if next_view not in VIEW_TYPES:
                raise ValueError('Invalid default_view')
            if 'properties' in body and body.get('expected_properties') != cur['properties']:
                raise HTTPException(409, 'Properties changed. Reload before editing.')
            next_props = cur['properties'] if 'properties' not in body else validate_properties(body['properties'])
            rec = c.execute(
                """UPDATE workspace_databases
                   SET name=%s, icon=%s, description=%s, properties=%s::jsonb, default_view=%s, updated=now()
                   WHERE id=%s RETURNING *""",
                (next_name, next_icon, next_desc, json.dumps(next_props, ensure_ascii=False), next_view, did),
            ).fetchone()
        return _format_db(rec)

    @app.delete('/api/databases/{db_id}')
    def delete_database(db_id: str, row=Depends(write_guard)):
        did = identifier(db_id)
        scope = row['scope']
        with mutation(scope, False) as c:
            scope.can_create(c)
            deleted = c.execute(
                'DELETE FROM workspace_databases WHERE id=%s AND workspace_id=%s RETURNING id',
                (did, scope.principal.workspace_id),
            ).fetchone()
            if not deleted:
                raise HTTPException(404, 'Database not found')
        return {'ok': True}

    @app.post('/api/databases/{db_id}/rows')
    def create_row(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid row payload')
        scope = row['scope']
        wid = scope.principal.workspace_id
        title = str(body.get('title', '') or '').strip()[:200] or '제목 없음'
        icon = str(body.get('icon', '') or '')[:16]
        cover = str(body.get('cover', '') or '')[:64]
        rid = str(uuid.uuid4())
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT properties FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            vals = validate_row_values(body.get('values', {}), props)
            pos_row = c.execute('SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s', (did,)).fetchone()
            rec = c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                (rid, did, wid, title, icon, cover, json.dumps(vals, ensure_ascii=False), int(pos_row['next_pos'])),
            ).fetchone()
            c.execute('UPDATE workspace_databases SET updated=now() WHERE id=%s', (did,))
        return _format_row(rec)

    @app.put('/api/databases/{db_id}/rows/{row_id}')
    def update_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid row update payload')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT properties FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            cur = c.execute(
                'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s',
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            next_title = cur['title'] if 'title' not in body else (str(body['title'] or '').strip()[:200] or cur['title'])
            next_icon = cur['icon'] if 'icon' not in body else str(body['icon'] or '')[:16]
            next_cover = cur['cover'] if 'cover' not in body else str(body['cover'] or '')[:64]
            if 'values' in body:
                merged = dict(cur['values'] if isinstance(cur['values'], dict) else {})
                for k, v in (body['values'] or {}).items():
                    if v is None or v == '':
                        merged.pop(k, None)
                    else:
                        merged[k] = v
                next_vals = validate_row_values(merged, props)
            else:
                next_vals = cur['values'] if isinstance(cur['values'], dict) else {}
            rec = c.execute(
                """UPDATE database_rows
                   SET title=%s, icon=%s, cover=%s, values=%s::jsonb, updated=now()
                   WHERE id=%s RETURNING *""",
                (next_title, next_icon, next_cover, json.dumps(next_vals, ensure_ascii=False), rid),
            ).fetchone()
            c.execute('UPDATE workspace_databases SET updated=now() WHERE id=%s', (did,))
        return _format_row(rec)

    @app.delete('/api/databases/{db_id}/rows/{row_id}')
    def delete_row(db_id: str, row_id: str, row=Depends(write_guard)):
        did = identifier(db_id)
        rid = identifier(row_id)
        scope = row['scope']
        with mutation(scope, False) as c:
            scope.can_create(c)
            deleted = c.execute(
                'DELETE FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s RETURNING id',
                (rid, did, scope.principal.workspace_id),
            ).fetchone()
            if not deleted:
                raise HTTPException(404, 'Row not found')
        return {'ok': True}

    @app.post('/api/databases/{db_id}/rows/{row_id}/open-page')
    def open_or_create_row_page(db_id: str, row_id: str, row=Depends(write_guard)):
        did = identifier(db_id)
        rid = identifier(row_id)
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.member(c)
            cur = c.execute(
                """SELECT r.*, d.name AS db_name, d.properties AS db_props
                   FROM database_rows r JOIN workspace_databases d ON d.id=r.database_id
                   WHERE r.id=%s AND r.database_id=%s AND r.workspace_id=%s""",
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            if cur['note_id']:
                exists = c.execute('SELECT id FROM notes WHERE id=%s AND NOT deleted', (cur['note_id'],)).fetchone()
                if exists:
                    scope.require(str(exists['id']), 'read', c)
                    return {'note_id': str(exists['id'])}
            scope.can_create(c)
            # Create a linked wiki note with structured metadata summary
            props = cur['db_props'] if isinstance(cur['db_props'], list) else []
            vals = cur['values'] if isinstance(cur['values'], dict) else {}
            prop_lines = [f"- **{p['name']}**: {vals[p['id']]}" for p in props if p['id'] in vals]
            body = f"## {cur['db_name']}\n" + ('\n'.join(prop_lines) if prop_lines else '') + '\n\n'
            note_id = save_note(cur['title'], body, connection=c, scope=scope)
            c.execute('UPDATE database_rows SET note_id=%s, updated=now() WHERE id=%s', (note_id, rid))
            if cur['icon'] or cur['cover']:
                c.execute('UPDATE notes SET icon=%s, cover=%s WHERE id=%s', (cur['icon'].removeprefix('e:'), cur['cover'], note_id))
        return {'note_id': note_id}
