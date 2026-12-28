"""Strictly AccessScope-bounded read-only tools for the Graphstead agent."""
import json
import math
import re
from uuid import UUID

from fastapi import HTTPException

from . import read_service
from .infra.storage import db

MAX_ARG_BYTES = 4_096
MAX_RESULT_BYTES = 12_288
MAX_TOTAL_RESULT_BYTES = 65_536
MAX_BODY_CHARS = 8_000
MAX_LIST_LIMIT = 50
MAX_GRAPH_NOTES = 400
MAX_GRAPH_BYTES = 2_000_000

TASK_RE = re.compile(r'^\s*[-*]\s+\[([ xX])\]\s+(.+)$', re.MULTILINE)

TOOL_DEFS = [
    {
        'name': 'get_workspace_info',
        'description': 'Return the active workspace ID, name, caller role, and counts of visible local notes and workspace databases.',
        'parameters': {
            'type': 'object',
            'properties': {},
            'required': [],
            'additionalProperties': False,
        },
    },
    {
        'name': 'list_notes',
        'description': 'List visible notes in the active scope (title metadata only, sorted by most recently updated). Use this for inventory questions like "what notes exist?".',
        'parameters': {
            'type': 'object',
            'properties': {
                'query': {
                    'type': ['string', 'null'],
                    'description': 'Optional literal case-insensitive title substring filter (<=240 chars), or null.',
                },
                'limit': {
                    'type': ['integer', 'null'],
                    'description': 'Optional max rows (1-50, default 20), or null.',
                },
            },
            'required': ['query', 'limit'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'read_note',
        'description': 'Read a single visible note by UUID (up to 8000 chars). Call list_notes or search_notes first if you do not have the UUID.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': {
                    'type': 'string',
                    'description': 'UUID of the visible note to read.',
                },
            },
            'required': ['note_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'search_notes',
        'description': 'Search visible notes using hybrid semantic+keyword retrieval or literal keyword search.',
        'parameters': {
            'type': 'object',
            'properties': {
                'query': {
                    'type': 'string',
                    'description': 'Search query (1-240 characters).',
                },
                'mode': {
                    'type': ['string', 'null'],
                    'enum': ['hybrid', 'keyword', None],
                    'description': 'Search mode ("hybrid" or "keyword"), or null for hybrid.',
                },
            },
            'required': ['query', 'mode'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'get_graph_neighbors',
        'description': 'Return direct incoming and outgoing wikilink/relation edges connected to a visible note.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': {
                    'type': 'string',
                    'description': 'UUID of the visible anchor note.',
                },
            },
            'required': ['note_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'get_backlinks',
        'description': 'Return incoming backlinks referencing a visible note with short surrounding context.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': {
                    'type': 'string',
                    'description': 'UUID of the visible target note.',
                },
            },
            'required': ['note_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'list_databases',
        'description': 'List databases in the active workspace with name, description, row count, and default view.',
        'parameters': {
            'type': 'object',
            'properties': {},
            'required': [],
            'additionalProperties': False,
        },
    },
    {
        'name': 'extract_tasks',
        'description': 'Extract markdown checklist items (- [ ] / - [x]) from one visible note or recent visible notes.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': {
                    'type': ['string', 'null'],
                    'description': 'Optional UUID of a single visible note, or null to scan recent visible notes.',
                },
            },
            'required': ['note_id'],
            'additionalProperties': False,
        },
    },
]

TOOL_BY_NAME = {t['name']: t for t in TOOL_DEFS}
ALL_TOOL_NAMES = tuple(TOOL_BY_NAME.keys())

SCOPE_TOOLS = {
    'workspace': ALL_TOOL_NAMES,
    'note': ('read_note', 'extract_tasks'),
    'graph': ('list_notes', 'read_note', 'search_notes', 'get_graph_neighbors', 'get_backlinks', 'extract_tasks'),
    'chat': (),
}

STEP_LABELS = {
    'get_workspace_info': ('워크스페이스 정보 확인', 'Inspect workspace info'),
    'list_notes': ('문서 목록 조회', 'List notes'),
    'read_note': ('문서 읽기', 'Read note'),
    'search_notes': ('문서 검색', 'Search notes'),
    'get_graph_neighbors': ('그래프 이웃 확인', 'Inspect graph neighbors'),
    'get_backlinks': ('역링크 확인', 'Inspect backlinks'),
    'list_databases': ('데이터베이스 목록 조회', 'List databases'),
    'extract_tasks': ('할 일 추출', 'Extract tasks'),
}


def allowed_tool_defs(scope_mode: str) -> list[dict]:
    names = SCOPE_TOOLS.get(scope_mode, ())
    return [TOOL_BY_NAME[n] for n in names]


def responses_tools(scope_mode: str) -> list[dict]:
    return [
        {
            'type': 'function',
            'name': t['name'],
            'description': t['description'],
            'parameters': t['parameters'],
            'strict': True,
        }
        for t in allowed_tool_defs(scope_mode)
    ]


def chat_completion_tools(scope_mode: str) -> list[dict]:
    return [
        {
            'type': 'function',
            'function': {
                'name': t['name'],
                'description': t['description'],
                'parameters': t['parameters'],
            },
        }
        for t in allowed_tool_defs(scope_mode)
    ]


def _no_dup_object(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError('Duplicate key')
        out[k] = v
    return out


def parse_arguments(raw_args: str) -> dict:
    if not isinstance(raw_args, str):
        raise ValueError('Invalid arguments')
    if len(raw_args.encode('utf-8')) > MAX_ARG_BYTES:
        raise ValueError('Arguments too large')
    stripped = raw_args.strip() or '{}'
    parsed = json.loads(stripped, object_pairs_hook=_no_dup_object, parse_constant=lambda _x: (_ for _ in ()).throw(ValueError('Non-finite number')))
    if not isinstance(parsed, dict):
        raise ValueError('Arguments must be an object')
    return parsed


def _parse_uuid(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError('Invalid UUID')
    return str(UUID(value.strip()))


def _clamp_str(value, limit: int) -> str:
    s = value if isinstance(value, str) else ''
    return s[:limit]


def _fit_json(data: dict, limit: int = MAX_RESULT_BYTES) -> str:
    if limit <= 0:
        return ''
    encoded = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    if len(encoded.encode('utf-8')) <= limit:
        return encoded
    slim = dict(data)
    if 'body' in slim and isinstance(slim['body'], str):
        slim['body'] = slim['body'][: max(256, len(slim['body']) // 2)]
        slim['truncated'] = True
    for list_key in ('notes', 'hits', 'edges', 'backlinks', 'databases', 'tasks'):
        if list_key in slim and isinstance(slim[list_key], list) and len(slim[list_key]) > 1:
            slim[list_key] = slim[list_key][: max(1, len(slim[list_key]) // 2)]
            slim['truncated'] = True
    encoded = json.dumps(slim, ensure_ascii=False, separators=(',', ':'))
    if len(encoded.encode('utf-8')) <= limit:
        return encoded
    for fallback in (
        '{"truncated":true,"error":"result_too_large"}',
        '{"error":"budget"}',
        '{}',
    ):
        if len(fallback.encode('utf-8')) <= limit:
            return fallback
    return ''


def _extract_tasks(body: str) -> list[dict]:
    out = []
    for match in TASK_RE.finditer((body or '')[:MAX_BODY_CHARS]):
        text = match.group(2).strip()[:240]
        if text:
            out.append({'text': text, 'done': match.group(1).lower() == 'x'})
    return out


class ToolContext:
    def __init__(
        self,
        *,
        scope,
        scope_mode: str,
        lang: str,
        desktop: bool,
        expected_cfg_id,
        local_ids_fn,
        check_sources_fn,
        initial_allowed_ids: list[str],
        active_note_id: str | None = None,
        active_title: str = '',
        active_draft_body: str | None = None,
        active_rev: int = 0,
        graph_seed_id: str | None = None,
        graph_frozen_ids: set[str] | None = None,
        sources: set[str] | None = None,
        citations: list[dict] | None = None,
        steps: list[dict] | None = None,
    ):
        self.scope = scope
        self.scope_mode = scope_mode
        self.lang = lang
        self.desktop = desktop
        self.expected_cfg_id = expected_cfg_id
        self.local_ids_fn = local_ids_fn
        self.check_sources_fn = check_sources_fn
        self.initial_allowed = set(initial_allowed_ids)
        self.active_note_id = active_note_id
        self.active_title = active_title
        self.active_draft_body = active_draft_body
        self.active_rev = active_rev
        self.graph_seed_id = graph_seed_id
        self.graph_frozen_ids = set(graph_frozen_ids) if graph_frozen_ids is not None else None
        self.sources = sources if sources is not None else set()
        self.citations = citations if citations is not None else []
        self._cite_keys = {
            (c.get('id'), c.get('revision'), c.get('anchor', '')) for c in self.citations
        }
        self.steps = steps if steps is not None else []
        self.total_bytes = 0

    def _add_citation(self, nid: str, title: str, heading: str, anchor: str, snippet: str, revision: int) -> int:
        key = (nid, revision, anchor or '')
        for idx, existing in enumerate(self.citations):
            if (existing.get('id'), existing.get('revision'), existing.get('anchor', '')) == key:
                return idx + 1
        self._cite_keys.add(key)
        self.citations.append({
            'id': nid,
            'title': title,
            'heading': heading or title,
            'anchor': anchor or '',
            'snippet': _clamp_str(snippet, 480),
            'revision': int(revision or 1),
        })
        return len(self.citations)

    def _record_step(self, tool: str, status: str, detail: str):
        ko_label, en_label = STEP_LABELS.get(tool, (tool, tool))
        self.steps.append({
            'tool': tool,
            'label': ko_label if self.lang == 'ko' else en_label,
            'status': status,
            'detail': detail,
        })

    def _current_bounds(self, c) -> list[str]:
        self.check_sources_fn(self.scope, c, self.sources, self.desktop, self.expected_cfg_id)
        live = set(self.local_ids_fn(self.scope, c)) & self.initial_allowed
        if self.scope_mode == 'note':
            return [self.active_note_id] if (self.active_note_id and self.active_note_id in live) else []
        if self.scope_mode == 'graph':
            if not self.graph_seed_id or self.graph_seed_id not in live:
                raise HTTPException(403, 'Graph seed page is unavailable')
            live_sorted = sorted(live)
            if not self._check_graph_size(c, live_sorted):
                raise HTTPException(409, 'Graph is too large to verify')
            g = read_service.graph_data(live_sorted)
            current_nbrs = {self.graph_seed_id}
            for e in g['edges']:
                s_id, t_id = str(e['source']), str(e['target'])
                if s_id == self.graph_seed_id and t_id in live:
                    current_nbrs.add(t_id)
                elif t_id == self.graph_seed_id and s_id in live:
                    current_nbrs.add(s_id)
            frozen = self.graph_frozen_ids or {self.graph_seed_id}
            allowed_now = live & frozen & current_nbrs
            if not self.sources.issubset(allowed_now):
                raise HTTPException(409, 'Source access changed')
            return sorted(allowed_now)
        return sorted(live)

    def _charge(self, data: dict, reserve: int = 0) -> str:
        remaining = MAX_TOTAL_RESULT_BYTES - self.total_bytes - max(0, reserve)
        if remaining <= 0:
            return ''
        payload = _fit_json(data, min(MAX_RESULT_BYTES, remaining))
        self.total_bytes += len(payload.encode('utf-8'))
        return payload

    def _check_graph_size(self, c, allowed_ids: list[str]) -> bool:
        if len(allowed_ids) > MAX_GRAPH_NOTES:
            return False
        row = c.execute(
            'SELECT coalesce(sum(octet_length(body)), 0) AS total_bytes FROM notes WHERE NOT deleted AND id=ANY(%s::uuid[])',
            (allowed_ids,),
        ).fetchone()
        return bool(row and int(row['total_bytes']) <= MAX_GRAPH_BYTES)

    def execute(self, name: str, raw_args: str, reserve: int = 0) -> str:
        if MAX_TOTAL_RESULT_BYTES - self.total_bytes - max(0, reserve) < 32:
            self._record_step(name if name in TOOL_BY_NAME else 'unknown_tool', 'error', 'budget_exhausted')
            return self._charge({'error': 'budget_exhausted'}, reserve=reserve)

        allowed_names = SCOPE_TOOLS.get(self.scope_mode, ())
        if name not in allowed_names:
            self._record_step(name if name in TOOL_BY_NAME else 'unknown_tool', 'error', 'not_allowed')
            return self._charge({'error': 'tool_unavailable'}, reserve=reserve)

        try:
            args = parse_arguments(raw_args)
        except Exception:
            self._record_step(name, 'error', 'invalid_arguments')
            return self._charge({'error': 'invalid_arguments'}, reserve=reserve)

        spec = TOOL_BY_NAME[name]
        expected_keys = set(spec['parameters']['properties'].keys())
        if not set(args.keys()).issubset(expected_keys):
            self._record_step(name, 'error', 'invalid_arguments')
            return self._charge({'error': 'invalid_arguments'}, reserve=reserve)
        for req in spec['parameters']['required']:
            if req not in args:
                self._record_step(name, 'error', 'invalid_arguments')
                return self._charge({'error': 'invalid_arguments'}, reserve=reserve)

        try:
            result = self._dispatch(name, args)
        except HTTPException as exc:
            if exc.status_code in (401, 403, 409):
                raise
            self._record_step(name, 'error', 'unavailable')
            result = {'error': 'unavailable'}
        except ValueError:
            self._record_step(name, 'error', 'invalid_arguments')
            result = {'error': 'invalid_arguments'}
        except Exception:
            self._record_step(name, 'error', 'unavailable')
            result = {'error': 'unavailable'}

        return self._charge(result, reserve=reserve)

    def _dispatch(self, name: str, args: dict) -> dict:
        if name == 'get_workspace_info':
            with db() as c:
                allowed_ids = self._current_bounds(c)
                ws = c.execute(
                    """SELECT w.id, w.name, m.role
                       FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
                       WHERE w.id = %s AND m.user_id = %s""",
                    (self.scope.principal.workspace_id, self.scope.principal.user_id),
                ).fetchone()
                if not ws:
                    raise HTTPException(403, 'Workspace access denied')
                db_count = c.execute(
                    'SELECT count(*) AS cnt FROM workspace_databases WHERE workspace_id=%s',
                    (self.scope.principal.workspace_id,),
                ).fetchone()['cnt']
            self._record_step(name, 'done', f"{ws['name']} ({len(allowed_ids)})")
            return {
                'workspace_id': str(ws['id']),
                'name': ws['name'],
                'role': ws['role'],
                'note_count': len(allowed_ids),
                'database_count': int(db_count),
            }

        if name == 'list_notes':
            q = args.get('query')
            if q is not None:
                if not isinstance(q, str) or len(q) > 240:
                    raise ValueError('Invalid query')
                q = q.strip()
            limit = args.get('limit')
            if limit is None:
                limit = 20
            elif type(limit) is not int or limit < 1 or limit > MAX_LIST_LIMIT:
                raise ValueError('Invalid limit')
            with db() as c:
                allowed_ids = self._current_bounds(c)
                if not allowed_ids:
                    rows = []
                elif q:
                    pat = '%' + q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
                    rows = c.execute(
                        """SELECT n.id, n.title, n.rev, n.updated, n.parent_id,
                                  CASE WHEN cardinality(m.categories)>0 THEN m.categories[1]
                                       WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1)
                                       ELSE '' END AS notebook
                           FROM notes n LEFT JOIN manual_annotations m ON m.note_id=n.id
                           WHERE NOT n.deleted AND n.id=ANY(%s::uuid[]) AND lower(n.title) LIKE lower(%s)
                           ORDER BY n.updated DESC, n.id LIMIT %s""",
                        (allowed_ids, pat, limit + 1),
                    ).fetchall()
                else:
                    rows = c.execute(
                        """SELECT n.id, n.title, n.rev, n.updated, n.parent_id,
                                  CASE WHEN cardinality(m.categories)>0 THEN m.categories[1]
                                       WHEN position(': ' in n.title)>0 THEN split_part(n.title,': ',1)
                                       ELSE '' END AS notebook
                           FROM notes n LEFT JOIN manual_annotations m ON m.note_id=n.id
                           WHERE NOT n.deleted AND n.id=ANY(%s::uuid[])
                           ORDER BY n.updated DESC, n.id LIMIT %s""",
                        (allowed_ids, limit + 1),
                    ).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            allowed_set = set(allowed_ids)
            notes = []
            for r in rows:
                nid = str(r['id'])
                self.sources.add(nid)
                pid = str(r['parent_id']) if r['parent_id'] else None
                notes.append({
                    'id': nid,
                    'title': r['title'],
                    'rev': int(r['rev']),
                    'updated': r['updated'].isoformat() if hasattr(r['updated'], 'isoformat') else str(r['updated']),
                    'parent_id': pid if pid in allowed_set else None,
                    'notebook': r['notebook'] or '',
                })
            self._record_step(
                name,
                'done',
                (f'{len(notes)}건' + ('+' if has_more else '')) if self.lang == 'ko' else (f'{len(notes)} note(s)' + ('+' if has_more else '')),
            )
            return {'notes': notes, 'count': len(notes), 'has_more': has_more, 'metadata_only': True}

        if name == 'read_note':
            nid = _parse_uuid(args['note_id'])
            if self.scope_mode == 'note' and self.active_note_id == nid and self.active_draft_body is not None:
                with db() as c:
                    allowed_ids = self._current_bounds(c)
                if nid not in allowed_ids:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'note_unavailable'}
                self.sources.add(nid)
                body = self.active_draft_body
                truncated = len(body) > MAX_BODY_CHARS
                snippet = body[:MAX_BODY_CHARS]
                ref = self._add_citation(nid, self.active_title or nid, self.active_title or nid, '', snippet[:240], self.active_rev or 1)
                self._record_step(name, 'done', f'{self.active_title or nid} (draft)')
                return {
                    'id': nid,
                    'title': self.active_title,
                    'rev': int(self.active_rev or 1),
                    'unsaved_draft': True,
                    'body': snippet,
                    'truncated': truncated,
                    'citation': f'[{ref}]',
                }
            with db() as c:
                allowed_ids = self._current_bounds(c)
            if nid not in allowed_ids:
                self._record_step(name, 'error', 'unavailable')
                return {'error': 'note_unavailable'}
            n = read_service.read_note(nid, allowed_ids)
            with db() as c:
                still = self._current_bounds(c)
            if nid not in still:
                raise HTTPException(403, 'Source access revoked')
            self.sources.add(nid)
            raw_body = n['body'] or ''
            truncated = len(raw_body) > MAX_BODY_CHARS
            body_slice = raw_body[:MAX_BODY_CHARS]
            ref = self._add_citation(nid, n['title'], n['title'], '', body_slice[:240], int(n['rev']))
            self._record_step(name, 'done', f"{n['title']} (v{n['rev']})")
            return {
                'id': nid,
                'title': n['title'],
                'rev': int(n['rev']),
                'body': body_slice,
                'truncated': truncated,
                'citation': f'[{ref}]',
            }

        if name == 'search_notes':
            q = args['query']
            if not isinstance(q, str) or not q.strip() or len(q.strip()) > 240:
                raise ValueError('Invalid query')
            mode = args.get('mode') or 'hybrid'
            if mode not in ('hybrid', 'keyword'):
                raise ValueError('Invalid mode')
            with db() as c:
                allowed_ids = self._current_bounds(c)
            if not allowed_ids:
                self._record_step(name, 'done', '0')
                return {'hits': [], 'mode': mode, 'semantic_available': True}
            raw_hits = read_service.search_notes(q.strip(), mode, allowed_ids, expand=False)
            semantic_ok = getattr(raw_hits, 'semantic_available', True)
            with db() as c:
                still = set(self._current_bounds(c))
            hits = []
            for h in raw_hits:
                hid = str(h['id'])
                if hid not in still:
                    continue
                self.sources.add(hid)
                rev = int(h.get('revision') or 1)
                heading = h.get('heading') or h['title']
                anchor = h.get('anchor') or ''
                snippet = _clamp_str(h.get('snippet') or h.get('passage') or '', 480)
                ref = self._add_citation(hid, h['title'], heading, anchor, snippet, rev)
                hits.append({
                    'citation': f'[{ref}]',
                    'id': hid,
                    'title': h['title'],
                    'heading': heading,
                    'anchor': anchor,
                    'revision': rev,
                    'snippet': snippet,
                })
                if len(hits) >= 8:
                    break
            detail = (
                (f'결과 {len(hits)}건' if self.lang == 'ko' else f'{len(hits)} hit(s)')
                + ('' if semantic_ok else (' (키워드 폴백)' if self.lang == 'ko' else ' (keyword fallback)'))
            )
            self._record_step(name, 'done', detail)
            return {'hits': hits, 'mode': mode, 'semantic_available': bool(semantic_ok)}

        if name in ('get_graph_neighbors', 'get_backlinks'):
            nid = _parse_uuid(args['note_id'])
            if self.scope_mode == 'graph' and self.graph_seed_id and nid != self.graph_seed_id:
                self._record_step(name, 'error', 'unavailable')
                return {'error': 'anchor_restricted'}
            with db() as c:
                allowed_ids = self._current_bounds(c)
                if nid not in allowed_ids:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'note_unavailable'}
                if not self._check_graph_size(c, allowed_ids):
                    self._record_step(name, 'error', 'graph_too_large')
                    return {'error': 'graph_too_large'}
            if name == 'get_graph_neighbors':
                g = read_service.graph_data(allowed_ids)
                with db() as c:
                    still = set(self._current_bounds(c))
                titles = {str(n['id']): n['title'] for n in g['nodes'] if str(n['id']) in still}
                edges = []
                for e in g['edges']:
                    src = str(e['source'])
                    dst = str(e['target'])
                    if src not in still or dst not in still:
                        continue
                    if src != nid and dst != nid:
                        continue
                    self.sources.update((src, dst))
                    edges.append({
                        'direction': 'out' if src == nid else 'in',
                        'kind': str(e.get('kind') or 'wikilink'),
                        'source_id': src,
                        'source_title': titles.get(src, ''),
                        'target_id': dst,
                        'target_title': titles.get(dst, ''),
                    })
                    if len(edges) >= 20:
                        break
                self.sources.add(nid)
                self._record_step(name, 'done', f'{len(edges)}건' if self.lang == 'ko' else f'{len(edges)} edge(s)')
                return {'note_id': nid, 'edges': edges, 'partial': len(edges) >= 20}
            else:
                bl = read_service.backlinks(nid, allowed_ids)
                with db() as c:
                    still = set(self._current_bounds(c))
                out = []
                for item in bl:
                    bid = str(item['id'])
                    if bid not in still:
                        continue
                    self.sources.add(bid)
                    rev = int(item.get('revision') or 1)
                    anchor = item.get('anchor') or ''
                    ctx = _clamp_str(item.get('context') or '', 220)
                    ref = self._add_citation(bid, item['title'], item['title'], anchor, ctx, rev)
                    out.append({
                        'citation': f'[{ref}]',
                        'id': bid,
                        'title': item['title'],
                        'context': ctx,
                        'anchor': anchor,
                        'revision': rev,
                        'kind': str(item.get('kind') or 'wikilink'),
                    })
                    if len(out) >= 12:
                        break
                self.sources.add(nid)
                self._record_step(name, 'done', f'{len(out)}건' if self.lang == 'ko' else f'{len(out)} link(s)')
                return {'note_id': nid, 'backlinks': out, 'partial': len(out) >= 12}

        if name == 'list_databases':
            with db() as c:
                self._current_bounds(c)
                rows = c.execute(
                    """SELECT d.id, d.name, d.description, d.default_view,
                              (SELECT count(*) FROM database_rows r WHERE r.database_id=d.id) AS row_count
                       FROM workspace_databases d
                       WHERE d.workspace_id=%s
                       ORDER BY d.updated DESC, d.id LIMIT 30""",
                    (self.scope.principal.workspace_id,),
                ).fetchall()
            dbs = [
                {
                    'id': str(r['id']),
                    'name': r['name'],
                    'description': _clamp_str(r['description'] or '', 300),
                    'row_count': int(r['row_count']),
                    'default_view': r['default_view'],
                }
                for r in rows
            ]
            self._record_step(name, 'done', f'{len(dbs)}개' if self.lang == 'ko' else f'{len(dbs)} db(s)')
            return {'databases': dbs, 'count': len(dbs)}

        if name == 'extract_tasks':
            target_id = args.get('note_id')
            if target_id is not None:
                target_id = _parse_uuid(target_id)
            if self.scope_mode == 'note':
                if not self.active_note_id:
                    return {'tasks': [], 'scanned_notes': 0}
                if target_id is not None and target_id != self.active_note_id:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'note_unavailable'}
                target_id = self.active_note_id
            with db() as c:
                allowed_ids = self._current_bounds(c)
                if target_id is not None:
                    if target_id not in allowed_ids:
                        self._record_step(name, 'error', 'unavailable')
                        return {'error': 'note_unavailable'}
                    if self.scope_mode == 'note' and self.active_draft_body is not None:
                        scan_rows = [{'id': target_id, 'title': self.active_title, 'body': self.active_draft_body}]
                    else:
                        scan_rows = c.execute(
                            'SELECT id, title, body FROM notes WHERE NOT deleted AND id=%s',
                            (target_id,),
                        ).fetchall()
                else:
                    scan_rows = c.execute(
                        'SELECT id, title, body FROM notes WHERE NOT deleted AND id=ANY(%s::uuid[]) ORDER BY updated DESC, id LIMIT 30',
                        (allowed_ids,),
                    ).fetchall()
            tasks = []
            for r in scan_rows:
                rid = str(r['id'])
                self.sources.add(rid)
                for item in _extract_tasks(r['body']):
                    tasks.append({'note_id': rid, 'note_title': r['title'], 'text': item['text'], 'done': item['done']})
                    if len(tasks) >= 40:
                        break
                if len(tasks) >= 40:
                    break
            self._record_step(name, 'done', f'{len(tasks)}건' if self.lang == 'ko' else f'{len(tasks)} task(s)')
            return {'tasks': tasks, 'scanned_notes': len(scan_rows), 'partial': len(tasks) >= 40 or (target_id is None and len(allowed_ids) > 30)}

        raise ValueError('Unknown tool')
