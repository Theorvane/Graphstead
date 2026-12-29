"""Notion-style Databases & Multi-View backend (Table / Board / Gallery / List / Calendar)."""
import json
import math
import re
import unicodedata
import uuid
from datetime import date
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Response

from .infra.storage import db
from .domain.titles import title_ok
from .workspace_api import identifier, mutation
from .workspace_migration import POLICY_LOCK
from . import store, workspace_api

PROP_TYPES = {'text', 'select', 'multi_select', 'number', 'date', 'checkbox', 'url'}
VIEW_TYPES = {'table', 'board', 'gallery', 'list'}
VIEW_KINDS = {'table', 'board', 'gallery', 'list', 'calendar'}
COLORS = {'gray', 'blue', 'green', 'yellow', 'red', 'purple', 'pink', 'orange'}
PROP_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,47}$')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
VIEW_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')
MAX_PROPERTIES = 30
MAX_OPTIONS = 40
MAX_MULTI = 20
MAX_TEXT = 300
MAX_VIEWS = 20
MAX_FILTERS = 12
MAX_SORTS = 3
MAX_REWRITE_ROWS = 500
BUILTIN_FIELDS = {'title', 'created', 'updated', 'position'}
_UNSET = object()

_PROPERTY_KEYS = {'id', 'name', 'type', 'options'}
_VIEW_KEYS = {
    'id', 'name', 'kind', 'visible_properties', 'widths', 'filters', 'filter_match', 'sorts',
    'group_by', 'date_property_id',
}
_FILTER_OPS = {
    'contains', 'equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'between',
    'in', 'any', 'all', 'is_empty', 'is_not_empty',
}

_STARTER_TEMPLATES_KO = {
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
            {
                'id': 'tags',
                'name': '태그',
                'type': 'multi_select',
                'options': [
                    {'value': '기획', 'color': 'blue'},
                    {'value': '개발', 'color': 'green'},
                    {'value': '버그', 'color': 'red'},
                    {'value': '긴급', 'color': 'orange'},
                ],
            },
            {'id': 'owner', 'name': '담당자', 'type': 'text'},
            {'id': 'done', 'name': '완료', 'type': 'checkbox'},
        ],
        'sample_rows': [
            {'title': 'LLM Wiki 아키텍처 정리', 'icon': 'i:sense', 'values': {'status': '진행 중', 'priority': '높음', 'tags': ['기획', '개발'], 'done': False}},
            {'title': 'MCP 도구 권한 점검', 'icon': 'i:lock', 'values': {'status': '할 일', 'priority': '보통', 'tags': ['버그'], 'done': False}},
            {'title': '첫 지식 베이스 세팅', 'icon': 'i:spark', 'values': {'status': '완료', 'priority': '낮음', 'tags': ['개발'], 'done': True}},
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
            {'title': '지식 그래프 설계 원칙', 'icon': 'i:links', 'cover': 'gradient-lavender', 'values': {'category': '개념', 'status': '검토 중', 'tags': ['Wiki']}},
        ],
    },
    'blank': {
        'icon': 'i:table',
        'default_view': 'table',
        'properties': [],
        'sample_rows': [],
    },
}

_STARTER_TEMPLATES_EN = {
    'tasks': {
        'icon': 'i:check',
        'default_view': 'board',
        'properties': [
            {
                'id': 'status',
                'name': 'Status',
                'type': 'select',
                'options': [
                    {'value': 'To do', 'color': 'gray'},
                    {'value': 'In progress', 'color': 'blue'},
                    {'value': 'Done', 'color': 'green'},
                ],
            },
            {
                'id': 'priority',
                'name': 'Priority',
                'type': 'select',
                'options': [
                    {'value': 'High', 'color': 'red'},
                    {'value': 'Medium', 'color': 'yellow'},
                    {'value': 'Low', 'color': 'gray'},
                ],
            },
            {'id': 'due', 'name': 'Due date', 'type': 'date'},
            {
                'id': 'tags',
                'name': 'Tags',
                'type': 'multi_select',
                'options': [
                    {'value': 'Planning', 'color': 'blue'},
                    {'value': 'Development', 'color': 'green'},
                    {'value': 'Bug', 'color': 'red'},
                    {'value': 'Urgent', 'color': 'orange'},
                ],
            },
            {'id': 'owner', 'name': 'Owner', 'type': 'text'},
            {'id': 'done', 'name': 'Done', 'type': 'checkbox'},
        ],
        'sample_rows': [
            {'title': 'LLM Wiki architecture notes', 'icon': 'i:sense', 'values': {'status': 'In progress', 'priority': 'High', 'tags': ['Planning', 'Development'], 'done': False}},
            {'title': 'MCP tool permission audit', 'icon': 'i:lock', 'values': {'status': 'To do', 'priority': 'Medium', 'tags': ['Bug'], 'done': False}},
            {'title': 'Initial knowledge base setup', 'icon': 'i:spark', 'values': {'status': 'Done', 'priority': 'Low', 'tags': ['Development'], 'done': True}},
        ],
    },
    'wiki_hub': {
        'icon': 'i:book',
        'default_view': 'gallery',
        'properties': [
            {
                'id': 'category',
                'name': 'Category',
                'type': 'select',
                'options': [
                    {'value': 'Concept', 'color': 'purple'},
                    {'value': 'Guide', 'color': 'blue'},
                    {'value': 'Reference', 'color': 'green'},
                    {'value': 'Idea', 'color': 'orange'},
                ],
            },
            {
                'id': 'status',
                'name': 'Review status',
                'type': 'select',
                'options': [
                    {'value': 'Draft', 'color': 'gray'},
                    {'value': 'In review', 'color': 'yellow'},
                    {'value': 'Approved', 'color': 'green'},
                ],
            },
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [{'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'source', 'name': 'Source URL', 'type': 'url'},
        ],
        'sample_rows': [
            {'title': 'Graphstead RAG pipeline overview', 'icon': 'i:spark', 'cover': 'gradient-ocean', 'values': {'category': 'Guide', 'status': 'Approved', 'tags': ['RAG', 'Wiki']}},
            {'title': 'Knowledge graph design principles', 'icon': 'i:links', 'cover': 'gradient-lavender', 'values': {'category': 'Concept', 'status': 'In review', 'tags': ['Wiki']}},
        ],
    },
    'blank': {
        'icon': 'i:table',
        'default_view': 'table',
        'properties': [],
        'sample_rows': [],
    },
}

STARTER_TEMPLATES = _STARTER_TEMPLATES_KO
STARTER_TEMPLATES_EN = _STARTER_TEMPLATES_EN


def _template_for(lang: str, key: str) -> dict:
    if not isinstance(key, str) or key not in ('tasks', 'wiki_hub', 'blank'):
        raise ValueError('Unknown template')
    catalog = STARTER_TEMPLATES_EN if lang == 'en' else STARTER_TEMPLATES
    return catalog[key]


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


def _reject_label_chars(value: str):
    for ch in value:
        if unicodedata.category(ch) in ('Cc', 'Cf'):
            raise ValueError('Invalid control character')


def _plain_text(value, *, minimum=1, maximum=MAX_TEXT, label='value'):
    if not isinstance(value, str):
        raise ValueError(f'Invalid {label}')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError(f'Invalid {label}') from None
    if '\x00' in value or value != value.strip() or not minimum <= len(value) <= maximum:
        raise ValueError(f'Invalid {label}')
    _reject_label_chars(value)
    return value


def _valid_date_string(value):
    if not isinstance(value, str) or not DATE_RE.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def validate_properties(props) -> list[dict]:
    if not isinstance(props, list) or len(props) > MAX_PROPERTIES:
        raise ValueError('Properties must be a list of at most 30 fields')
    seen = set()
    clean = []
    for raw in props:
        if not isinstance(raw, dict):
            raise ValueError('Invalid property schema')
        if set(raw.keys()) - _PROPERTY_KEYS:
            raise ValueError('Unknown property field')
        pid = raw.get('id')
        if not isinstance(pid, str) or not PROP_ID_RE.fullmatch(pid) or pid in seen:
            raise ValueError(f'Invalid or duplicate property id: {pid}')
        seen.add(pid)
        pname = raw.get('name')
        if not isinstance(pname, str) or '\x00' in pname:
            raise ValueError('Property name requires 1–60 characters')
        try:
            pname.encode('utf-8')
        except UnicodeEncodeError:
            raise ValueError('Invalid property name') from None
        pname = pname.strip()
        if not 1 <= len(pname) <= 60:
            raise ValueError('Property name requires 1–60 characters')
        ptype = raw.get('type', 'text')
        if not isinstance(ptype, str) or ptype not in PROP_TYPES:
            raise ValueError(f'Unsupported property type: {ptype}')
        entry = {'id': pid, 'name': pname, 'type': ptype}
        if ptype in {'select', 'multi_select'}:
            opts_in = raw.get('options', [])
            if opts_in is None:
                opts_in = []
            if not isinstance(opts_in, list) or len(opts_in) > MAX_OPTIONS:
                raise ValueError('Select options must be a bounded list of at most 40 options')
            opts = []
            opt_seen = set()
            for o in opts_in:
                if not isinstance(o, dict) or set(o.keys()) - {'value', 'color'}:
                    raise ValueError('Invalid select option')
                val = o.get('value')
                if not isinstance(val, str) or '\x00' in val:
                    raise ValueError('Invalid select option')
                try:
                    val.encode('utf-8')
                except UnicodeEncodeError:
                    raise ValueError('Invalid select option') from None
                if val != val.strip() or not 1 <= len(val) <= 60 or val in opt_seen:
                    raise ValueError('Invalid or duplicate select option')
                _reject_label_chars(val)
                col = o.get('color', 'gray')
                if not isinstance(col, str) or col not in COLORS:
                    raise ValueError('Invalid option color')
                opt_seen.add(val)
                opts.append({'value': val, 'color': col})
            entry['options'] = opts
        else:
            opts_in = raw.get('options')
            if opts_in not in (None, []):
                raise ValueError('Options are only supported for select fields')
        clean.append(entry)
    return clean


def validate_cell_value(prop: dict, value):
    ptype = prop['type']
    options = prop.get('options') if ptype in ('select', 'multi_select') and isinstance(prop.get('options'), list) else []
    option_values = {o.get('value') for o in options if isinstance(o, dict) and isinstance(o.get('value'), str)}
    if ptype == 'checkbox':
        if type(value) is not bool:
            raise ValueError('Checkbox requires a real boolean')
        return value
    if ptype == 'number':
        if type(value) is bool or not isinstance(value, (int, float)):
            raise ValueError('Number requires a numeric value')
        if isinstance(value, float) and not math.isfinite(value):
            raise ValueError('Number must be finite')
        return value
    if ptype == 'multi_select':
        if not isinstance(value, list) or len(value) > MAX_MULTI:
            raise ValueError('Invalid multi_select value')
        out = []
        for item in value:
            if not isinstance(item, str) or not 1 <= len(item) <= 60 or item != item.strip() or '\x00' in item:
                raise ValueError('Invalid multi_select item')
            _reject_label_chars(item)
            if item in out:
                raise ValueError('Duplicate multi_select value')
            if option_values and item not in option_values:
                raise ValueError('Unknown select option')
            out.append(item)
        return out
    if not isinstance(value, str):
        raise ValueError('Value requires a string')
    if not 1 <= len(value) <= MAX_TEXT or value != value.strip() or '\x00' in value:
        raise ValueError('Invalid value')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError('Invalid value') from None
    if ptype == 'date':
        if not _valid_date_string(value):
            raise ValueError('Invalid date')
        return value
    if ptype == 'url':
        if any(ch.isspace() or ord(ch) < 32 for ch in value):
            raise ValueError('Invalid url')
        try:
            parsed = urlsplit(value)
            _ = parsed.port
        except ValueError:
            raise ValueError('Invalid url') from None
        if parsed.scheme.lower() not in ('http', 'https') or not parsed.netloc or not parsed.hostname:
            raise ValueError('Invalid url')
        if parsed.username is not None or parsed.password is not None or '@' in parsed.netloc:
            raise ValueError('Invalid url')
        return value
    if ptype == 'select':
        if len(value) > 60:
            raise ValueError('Invalid select value')
        if option_values and value not in option_values:
            raise ValueError('Unknown select option')
        _reject_label_chars(value)
        return value
    _reject_label_chars(value)
    return value


def validate_row_values(values, properties: list[dict]) -> dict:
    if values is None:
        return {}
    if not isinstance(values, dict):
        raise ValueError('Row values must be an object')
    by_id = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    clean = {}
    for k, v in values.items():
        if not isinstance(k, str):
            raise ValueError('Property keys must be strings')
        if '\x00' in k:
            raise ValueError('Invalid property key')
        if k not in by_id:
            raise ValueError(f'Unknown property id: {k}')
        if v is None:
            continue
        clean[k] = validate_cell_value(by_id[k], v)
    return clean


def _validate_row_patch(values, properties: list[dict]) -> dict:
    if not isinstance(values, dict):
        raise ValueError('Row values must be an object')
    by_id = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    changes = {}
    for k, v in values.items():
        if not isinstance(k, str):
            raise ValueError('Property keys must be strings')
        if '\x00' in k:
            raise ValueError('Invalid property key')
        if k not in by_id:
            raise ValueError(f'Unknown property id: {k}')
        changes[k] = None if v is None else validate_cell_value(by_id[k], v)
    return changes


def _visible_values(values, properties: list[dict]) -> dict:
    if not isinstance(values, dict):
        return {}
    out = {}
    for p in properties:
        if not isinstance(p, dict):
            continue
        pid = p.get('id')
        if isinstance(pid, str) and pid in values:
            out[pid] = values[pid]
    return out


def _strict_rev(value, label='expected_rev'):
    if type(value) is not int or value < 1 or value > 9223372036854775807:
        raise ValueError(f'Invalid {label}')
    return value


def _require_rev(body: dict, key: str):
    if key not in body:
        raise ValueError(f'{key} is required')
    return _strict_rev(body.get(key), key)


def _strict_int(value, label, minimum=0, maximum=None):
    if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f'Invalid {label}')
    return value


def _row_title(value, *, default=None, current=None):
    if value is None or value == '':
        if default is not None:
            return default
        if current is not None:
            return current
        return '제목 없음'
    if not isinstance(value, str):
        raise ValueError('Invalid row title')
    title = value.strip()
    if not 1 <= len(title) <= 200:
        raise ValueError('Row title requires 1–200 characters')
    return title


def _strict_icon(value, label='icon'):
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > 16:
        raise ValueError(f'Invalid {label}')
    if '\x00' in value:
        raise ValueError(f'Invalid {label}')
    return value


def _strict_cover(value):
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > 64 or '\x00' in value:
        raise ValueError('Invalid cover')
    return value


def _db_name(value):
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError('Database name requires 1–100 characters')
    name = value.strip()
    if not 1 <= len(name) <= 100:
        raise ValueError('Database name requires 1–100 characters')
    return name


def _db_description(value):
    if value is None:
        return ''
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError('Invalid description')
    value = value.strip()
    if len(value) > 300:
        raise ValueError('Description must be at most 300 characters')
    return value


def _readable_note_ids(scope, c) -> set[str]:
    ids = scope.ids(c)
    if not ids:
        return set()
    rows = c.execute(
        'SELECT id FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
        (scope.principal.workspace_id, list(ids)),
    ).fetchall()
    return {str(r['id']) for r in rows}


def _summary_body(db_name, values, properties):
    prop_lines = []
    for p in properties:
        if not isinstance(p, dict) or not isinstance(p.get('id'), str) or p['id'] not in values:
            continue
        raw_val = values[p['id']]
        if isinstance(raw_val, list):
            rendered = ', '.join(str(x) for x in raw_val)
        elif isinstance(raw_val, bool):
            rendered = 'true' if raw_val else 'false'
        else:
            rendered = str(raw_val)
        prop_lines.append(f"- **{p.get('name', p['id'])}**: {rendered}")
    body = f"## {db_name}\n" + ('\n'.join(prop_lines) if prop_lines else '') + '\n\n'
    if len(body.encode('utf-8')) > 262144 or '\x00' in body:
        raise ValueError('Note exceeds 256 KiB')
    return body


def _commit_linked_pages(scope, pages, apply, operation):
    uploads = []
    commit_attempted = False
    try:
        for page in pages:
            _client, page['key'] = store.upload_note_object(
                page['note_id'], 1, page['body'], ledger=uploads
            )
        with workspace_api.db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            scope.authenticate(c)
            result = apply(c)
            for page in pages:
                if page.get('icon') or page.get('cover'):
                    c.execute(
                        'UPDATE notes SET icon=%s, cover=%s WHERE id=%s',
                        (
                            (page.get('icon') or '').removeprefix('e:'),
                            page.get('cover') or '',
                            page['note_id'],
                        ),
                    )
            scope.stamp(c)
            commit_attempted = True
        return result
    except BaseException:
        if commit_attempted:
            store.log_ambiguous_commit(operation)
        else:
            store.cleanup_note_objects(uploads)
        raise


def _view_names(lang='ko'):
    if lang == 'en':
        return {'table': 'Table', 'board': 'Board', 'gallery': 'Gallery', 'list': 'List', 'calendar': 'Calendar'}
    return {'table': '표', 'board': '보드', 'gallery': '갤러리', 'list': '목록', 'calendar': '캘린더'}


def _derive_virtual_views(properties, default_view, lang='ko'):
    names = _view_names(lang)
    property_ids = [p['id'] for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)]
    return [
        {
            'id': 'legacy-' + kind,
            'name': names[kind],
            'kind': kind,
            'visible_properties': list(property_ids),
            'widths': {},
            'filters': [],
            'filter_match': 'and',
            'sorts': [],
            'group_by': None,
            'date_property_id': None,
        }
        for kind in ('table', 'board', 'gallery', 'list')
    ]


def _effective_views(row, lang='ko'):
    props = row.get('properties') if hasattr(row, 'get') else row['properties']
    props = props if isinstance(props, list) else []
    stored = row.get('views') if hasattr(row, 'get') else row['views']
    default_view = row.get('default_view') if hasattr(row, 'get') else row['default_view']
    stored_default = row.get('default_view_id') if hasattr(row, 'get') else row.get('default_view_id')
    if isinstance(stored, list) and stored:
        views = stored
        ids = [v.get('id') for v in views if isinstance(v, dict)]
        if stored_default in ids:
            return views, stored_default
        match = next((v.get('id') for v in views if isinstance(v, dict) and v.get('kind') == default_view), None)
        return views, match if match is not None else (ids[0] if ids else None)
    views = _derive_virtual_views(props, default_view, lang)
    ids = {v['id'] for v in views}
    if stored_default in ids:
        return views, stored_default
    return views, 'legacy-' + default_view if default_view in VIEW_TYPES else 'legacy-table'


def effective_default_kind(row) -> str:
    views, default_id = _effective_views(row)
    for view in views:
        if isinstance(view, dict) and view.get('id') == default_id:
            kind = view.get('kind')
            if kind in VIEW_KINDS:
                return kind
    return row.get('default_view') if row.get('default_view') in VIEW_KINDS else 'table'


def _format_db(row, row_count: int | None = None, lang: str = 'ko') -> dict:
    props = row['properties'] if isinstance(row['properties'], list) else []
    views, default_view_id = _effective_views(row, lang)
    default_kind = effective_default_kind(row)
    out = {
        'id': str(row['id']),
        'workspace_id': str(row['workspace_id']),
        'name': row['name'],
        'icon': row['icon'],
        'description': row['description'],
        'properties': props,
        'default_view': row['default_view'],
        'default_view_id': default_view_id,
        'default_view_kind': default_kind,
        'views': views,
        'rev': int(row.get('rev', 1)) if hasattr(row, 'get') else int(row['rev']),
        'content_rev': int(row.get('content_rev', 1)) if hasattr(row, 'get') else int(row['content_rev']),
        'created': row['created'],
        'updated': row['updated'],
    }
    if row_count is not None:
        out['row_count'] = int(row_count)
    return out


def _format_row(row, properties=None, readable_notes=None) -> dict:
    props = properties if isinstance(properties, list) else []
    values = _visible_values(row['values'], props) if properties is not None else (
        row['values'] if isinstance(row['values'], dict) else {}
    )
    note_id = None
    if row.get('note_id') if hasattr(row, 'get') else row['note_id']:
        raw_note = str(row.get('note_id') if hasattr(row, 'get') else row['note_id'])
        if readable_notes is not None and raw_note in readable_notes:
            note_id = raw_note
    return {
        'id': str(row['id']),
        'database_id': str(row['database_id']),
        'note_id': note_id,
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'values': values,
        'position': int(row['position']),
        'rev': int(row.get('rev', 1)) if hasattr(row, 'get') else int(row['rev']),
        'created': row['created'],
        'updated': row['updated'],
    }


def _field_ref(raw, prop_map, *, allow_builtins=True):
    if isinstance(raw, str):
        if raw in prop_map:
            return {'kind': 'property', 'id': raw}
        if allow_builtins and raw in BUILTIN_FIELDS:
            return {'kind': 'builtin', 'name': raw}
        raise ValueError('Unknown field')
    if not isinstance(raw, dict):
        raise ValueError('Invalid field reference')
    kind = raw.get('kind', raw.get('source'))
    if kind is None:
        if 'property_id' in raw and len(raw) == 1:
            kind = 'property'
            pid = raw.get('property_id')
        elif 'builtin' in raw and len(raw) == 1:
            kind = 'builtin'
            name = raw.get('builtin')
        else:
            raise ValueError('Invalid field reference')
    else:
        if kind == 'property':
            pid = raw.get('id', raw.get('property_id'))
        elif kind == 'builtin':
            name = raw.get('name', raw.get('builtin'))
        else:
            raise ValueError('Invalid field reference')
    if kind == 'property':
        if not isinstance(pid, str) or pid not in prop_map:
            raise ValueError('Unknown property field')
        return {'kind': 'property', 'id': pid}
    if kind == 'builtin':
        if not allow_builtins or name not in BUILTIN_FIELDS:
            raise ValueError('Unknown builtin field')
        return {'kind': 'builtin', 'name': name}
    raise ValueError('Invalid field reference')


def _option_set(prop):
    return {o.get('value') for o in (prop.get('options') or []) if isinstance(o, dict) and isinstance(o.get('value'), str)}


def _validate_option_value(prop, value, *, max_len=60):
    value = _plain_text(value, maximum=max_len, label='option')
    options = _option_set(prop)
    if options and value not in options:
        raise ValueError('Unknown select option')
    return value


def _validate_filter_clause(raw, prop_map):
    if not isinstance(raw, dict) or set(raw.keys()) - {'field', 'op', 'value'}:
        raise ValueError('Invalid filter clause')
    if 'field' not in raw or 'op' not in raw:
        raise ValueError('Invalid filter clause')
    ref = _field_ref(raw.get('field'), prop_map)
    op = raw.get('op')
    if not isinstance(op, str) or op not in _FILTER_OPS:
        raise ValueError('Invalid filter operator')
    has_value = 'value' in raw and raw.get('value') is not None
    if op in ('is_empty', 'is_not_empty'):
        if has_value:
            raise ValueError('Filter does not take a value')
        return {'field': ref, 'op': op, 'value': None}
    if 'value' not in raw:
        raise ValueError('Filter requires a value')
    value = raw.get('value')
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            if op not in ('contains', 'equals', 'not_equals'):
                raise ValueError('Invalid filter operator for title')
            return {'field': ref, 'op': op, 'value': _plain_text(value, maximum=240, label='filter value')}
        if name == 'position':
            if op in ('equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'):
                if type(value) is not int or value < 0:
                    raise ValueError('Invalid position filter')
                return {'field': ref, 'op': op, 'value': value}
            if op == 'between':
                if (not isinstance(value, list) or len(value) != 2
                        or any(type(v) is not int or v < 0 for v in value) or value[0] > value[1]):
                    raise ValueError('Invalid position range')
                return {'field': ref, 'op': op, 'value': value}
            raise ValueError('Invalid filter operator for position')
        if op in ('equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'):
            if not _valid_date_string(value):
                raise ValueError('Invalid date filter')
            return {'field': ref, 'op': op, 'value': value}
        if op == 'between':
            if (not isinstance(value, list) or len(value) != 2
                    or not all(_valid_date_string(v) for v in value) or value[0] > value[1]):
                raise ValueError('Invalid date range')
            return {'field': ref, 'op': op, 'value': value}
        raise ValueError('Invalid filter operator')

    pid = ref['id']
    prop = prop_map[pid]
    ptype = prop['type']
    if ptype in ('text', 'url'):
        if op not in ('contains', 'equals', 'not_equals'):
            raise ValueError('Invalid filter operator for text')
        return {'field': ref, 'op': op, 'value': _plain_text(value, maximum=MAX_TEXT, label='filter value')}
    if ptype == 'select':
        if op in ('equals', 'not_equals'):
            return {'field': ref, 'op': op, 'value': _validate_option_value(prop, value)}
        if op == 'in':
            if not isinstance(value, list) or not 1 <= len(value) <= MAX_OPTIONS:
                raise ValueError('Invalid select list filter')
            vals = []
            for item in value:
                val = _validate_option_value(prop, item)
                if val not in vals:
                    vals.append(val)
            return {'field': ref, 'op': op, 'value': vals}
        raise ValueError('Invalid filter operator for select')
    if ptype == 'multi_select':
        if op in ('any', 'all'):
            if not isinstance(value, list) or not 1 <= len(value) <= MAX_MULTI:
                raise ValueError('Invalid multi_select filter')
            vals = []
            for item in value:
                val = _validate_option_value(prop, item)
                if val not in vals:
                    vals.append(val)
            return {'field': ref, 'op': op, 'value': vals}
        raise ValueError('Invalid filter operator for multi_select')
    if ptype == 'checkbox':
        if op not in ('equals', 'not_equals') or type(value) is not bool:
            raise ValueError('Invalid checkbox filter')
        return {'field': ref, 'op': op, 'value': value}
    if ptype == 'number':
        if op in ('equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'):
            if type(value) is bool or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise ValueError('Invalid number filter')
            return {'field': ref, 'op': op, 'value': value}
        if op == 'between':
            if (not isinstance(value, list) or len(value) != 2
                    or any(type(v) is bool or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value)
                    or value[0] > value[1]):
                raise ValueError('Invalid number range')
            return {'field': ref, 'op': op, 'value': value}
        raise ValueError('Invalid filter operator for number')
    if ptype == 'date':
        if op in ('equals', 'not_equals', 'gt', 'gte', 'lt', 'lte'):
            if not _valid_date_string(value):
                raise ValueError('Invalid date filter')
            return {'field': ref, 'op': op, 'value': value}
        if op == 'between':
            if (not isinstance(value, list) or len(value) != 2
                    or not all(_valid_date_string(v) for v in value) or value[0] > value[1]):
                raise ValueError('Invalid date range')
            return {'field': ref, 'op': op, 'value': value}
        raise ValueError('Invalid filter operator for date')
    raise ValueError('Unsupported filter property')


def _validate_filters(raw, prop_map, *, match='and'):
    if raw is None:
        return [], 'and'
    if isinstance(raw, dict):
        if set(raw.keys()) != {'match', 'clauses'}:
            raise ValueError('Invalid filters')
        match = raw.get('match')
        raw = raw.get('clauses')
    if not isinstance(raw, list) or len(raw) > MAX_FILTERS:
        raise ValueError('Filters must contain at most 12 clauses')
    if match not in ('and', 'or'):
        raise ValueError('Invalid filter match')
    return [_validate_filter_clause(clause, prop_map) for clause in raw], match


def _validate_sorts(raw, prop_map):
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_SORTS:
        raise ValueError('Sorts must contain at most 3 fields')
    out = []
    for item in raw:
        if not isinstance(item, dict) or set(item.keys()) != {'field', 'direction'}:
            raise ValueError('Invalid sort')
        ref = _field_ref(item.get('field'), prop_map)
        direction = item.get('direction')
        if direction not in ('asc', 'desc'):
            raise ValueError('Invalid sort direction')
        out.append({'field': ref, 'direction': direction})
    return out


def _validate_group_by(raw, prop_map):
    if raw is None:
        return None
    ref = _field_ref(raw, prop_map, allow_builtins=False)
    pid = ref['id']
    if prop_map[pid]['type'] not in ('select', 'checkbox'):
        raise ValueError('Grouping requires a select or checkbox field')
    return pid


def _validate_date_property(raw, prop_map, *, required=False):
    if raw is None:
        if required:
            raise ValueError('date_property_id is required')
        return None
    if isinstance(raw, dict):
        ref = _field_ref(raw, prop_map, allow_builtins=False)
        pid = ref['id']
    else:
        pid = raw
    if not isinstance(pid, str) or pid not in prop_map or prop_map[pid]['type'] != 'date':
        raise ValueError('Invalid date_property_id')
    return pid


def _validate_views(views, properties, lang='ko') -> list[dict]:
    if not isinstance(views, list) or len(views) > MAX_VIEWS:
        raise ValueError('Views must be a list of at most 20 views')
    prop_map = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    names = _view_names(lang)
    clean = []
    seen_ids = set()
    for raw in views:
        if not isinstance(raw, dict):
            raise ValueError('Invalid view')
        if set(raw.keys()) - _VIEW_KEYS:
            raise ValueError('Unknown view field')
        vid = raw.get('id')
        if not isinstance(vid, str) or not VIEW_ID_RE.fullmatch(vid) or vid in seen_ids or vid.startswith('legacy-'):
            raise ValueError('Invalid or duplicate view id')
        seen_ids.add(vid)
        kind = raw.get('kind')
        if kind not in VIEW_KINDS:
            raise ValueError('Invalid view kind')
        name = raw.get('name')
        if name is None:
            name = names[kind]
        if not isinstance(name, str):
            raise ValueError('Invalid view name')
        name = name.strip()
        if not 1 <= len(name) <= 60 or '\x00' in name:
            raise ValueError('Invalid view name')
        visible = raw.get('visible_properties')
        if visible is None:
            visible = list(prop_map.keys())
        if not isinstance(visible, list) or len(visible) > MAX_PROPERTIES:
            raise ValueError('Invalid visible_properties')
        vclean = []
        for pid in visible:
            if not isinstance(pid, str) or pid not in prop_map or pid in vclean:
                raise ValueError('Invalid visible property')
            vclean.append(pid)
        widths = raw.get('widths')
        if widths is None:
            widths = {}
        if not isinstance(widths, dict):
            raise ValueError('Invalid widths')
        wclean = {}
        for pid, width in widths.items():
            if not isinstance(pid, str) or (pid != 'title' and pid not in prop_map):
                raise ValueError('Invalid width property')
            if type(width) is not int or isinstance(width, bool):
                raise ValueError('Invalid width')
            minimum = 180 if pid == 'title' else 96
            if not minimum <= width <= 640:
                raise ValueError('Invalid width')
            wclean[pid] = width
        raw_filter_match = raw.get('filter_match', 'and')
        if raw_filter_match not in ('and', 'or'):
            raise ValueError('Invalid filter_match')
        filters, match = _validate_filters(raw.get('filters'), prop_map, match=raw_filter_match)
        sorts = _validate_sorts(raw.get('sorts'), prop_map)
        group_by = _validate_group_by(raw.get('group_by'), prop_map)
        date_property_id = _validate_date_property(raw.get('date_property_id'), prop_map)
        if kind == 'calendar' and date_property_id is None:
            raise ValueError('Calendar view requires a date property')
        clean.append({
            'id': vid,
            'name': name,
            'kind': kind,
            'visible_properties': vclean,
            'widths': wclean,
            'filters': filters,
            'filter_match': match,
            'sorts': sorts,
            'group_by': group_by,
            'date_property_id': date_property_id,
        })
    return clean


def _string_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='string' THEN r.values->>%s ELSE NULL END)", [pid, pid]


def _number_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='number' THEN (r.values->>%s)::numeric ELSE NULL END)", [pid, pid]


def _date_expr(pid):
    sql = ("(CASE WHEN jsonb_typeof(r.values->%s)='string' "
           "AND pg_input_is_valid(r.values->>%s,'date') "
           "THEN (r.values->>%s)::date ELSE NULL END)")
    return sql, [pid, pid, pid]


def _bool_expr(pid):
    return "(CASE WHEN jsonb_typeof(r.values->%s)='boolean' THEN (r.values->>%s)::boolean ELSE NULL END)", [pid, pid]


def _empty_expr(pid):
    sql = ("(r.values->%s IS NULL OR r.values->%s = 'null'::jsonb OR r.values->>%s = '' "
           "OR (jsonb_typeof(r.values->%s)='array' AND jsonb_array_length(r.values->%s)=0))")
    return sql, [pid] * 5


def _clause_sql(ref, op, value, prop_map):
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            if op == 'contains':
                return 'strpos(lower(r.title), lower(%s)) > 0', [value]
            if op == 'equals':
                return 'r.title = %s', [value]
            if op == 'not_equals':
                return 'r.title <> %s', [value]
            if op == 'is_empty':
                return "r.title = ''", []
            if op == 'is_not_empty':
                return "r.title <> ''", []
        if name == 'position':
            ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
            if op in ops:
                return f'r.position {ops[op]} %s', [value]
            if op == 'between':
                return 'r.position BETWEEN %s AND %s', [value[0], value[1]]
        if name in ('created', 'updated'):
            col = f'r.{name}::date'
            ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
            if op in ops:
                return f'{col} {ops[op]} %s::date', [value]
            if op == 'between':
                return f'{col} BETWEEN %s::date AND %s::date', [value[0], value[1]]
        raise ValueError('Unsupported builtin filter')

    pid = ref['id']
    prop = prop_map[pid]
    ptype = prop['type']
    if op == 'is_empty':
        return _empty_expr(pid)
    if op == 'is_not_empty':
        sql, params = _empty_expr(pid)
        return f'NOT {sql}', params
    if ptype in ('text', 'url', 'select'):
        expr, params = _string_expr(pid)
        if op == 'contains':
            return f'strpos(lower({expr}), lower(%s)) > 0', params + [value]
        if op == 'equals':
            return f'{expr} = %s', params + [value]
        if op == 'not_equals':
            return f'{expr} <> %s', params + [value]
        if op == 'in':
            return f'{expr} = ANY(%s::text[])', params + [list(value)]
        raise ValueError('Unsupported text filter')
    if ptype == 'multi_select':
        if op == 'any':
            sql = ("(jsonb_typeof(r.values->%s)='array' AND EXISTS "
                   "(SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])))")
            return sql, [pid, pid, list(value)]
        if op == 'all':
            parts = ["jsonb_typeof(r.values->%s)='array'"]
            params = [pid]
            for item in value:
                parts.append("EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = %s)")
                params.extend([pid, item])
            return '(' + ' AND '.join(parts) + ')', params
        raise ValueError('Unsupported multi_select filter')
    if ptype == 'checkbox':
        expr, params = _bool_expr(pid)
        operator = '=' if op == 'equals' else '<>'
        return f'{expr} {operator} %s', params + [value]
    if ptype == 'number':
        expr, params = _number_expr(pid)
        ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
        if op in ops:
            return f'{expr} {ops[op]} %s::numeric', params + [value]
        if op == 'between':
            return f'{expr} BETWEEN %s::numeric AND %s::numeric', params + [value[0], value[1]]
        raise ValueError('Unsupported number filter')
    if ptype == 'date':
        expr, params = _date_expr(pid)
        ops = {'equals': '=', 'not_equals': '<>', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}
        if op in ops:
            return f'{expr} {ops[op]} %s::date', params + [value]
        if op == 'between':
            return f'{expr} BETWEEN %s::date AND %s::date', params + [value[0], value[1]]
        raise ValueError('Unsupported date filter')
    raise ValueError('Unsupported filter')


def _group_expr(pid, prop_map):
    ptype = prop_map[pid]['type']
    if ptype == 'checkbox':
        return ("(CASE WHEN jsonb_typeof(r.values->%s)='boolean' "
                "THEN (r.values->>%s)::boolean ELSE NULL END)"), [pid, pid]
    return ("(CASE WHEN jsonb_typeof(r.values->%s)='string' "
            "THEN r.values->>%s ELSE NULL END)"), [pid, pid]


def _sort_expr(ref, prop_map):
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            return 'lower(r.title)', [], True
        if name == 'position':
            return 'r.position', [], False
        return f'r.{name}', [], False
    pid = ref['id']
    ptype = prop_map[pid]['type']
    if ptype == 'number':
        sql, params = _number_expr(pid)
        return sql, params, False
    if ptype == 'date':
        sql, params = _date_expr(pid)
        return sql, params, False
    if ptype == 'checkbox':
        sql, params = _bool_expr(pid)
        return sql, params, False
    if ptype == 'multi_select':
        sql = "(CASE WHEN jsonb_typeof(r.values->%s)='array' THEN r.values->%s::text ELSE NULL END)"
        return sql, [pid, pid], True
    sql, params = _string_expr(pid)
    return f'lower({sql})', params, True


def run_database_query(
    c,
    scope,
    drow,
    *,
    view_id=None,
    q=None,
    filters=None,
    filter_match=None,
    sorts=None,
    group_by=None,
    group_key=_UNSET,
    date_property_id=None,
    date_from=None,
    date_to=None,
    undated_only=False,
    limit=50,
    offset=0,
    lang='ko',
):
    props = drow['properties'] if isinstance(drow['properties'], list) else []
    prop_map = {p['id']: p for p in props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    did = str(drow['id'])
    wid = str(drow['workspace_id'])
    views, default_view_id = _effective_views(drow, lang)
    if view_id is not None:
        if not isinstance(view_id, str):
            raise ValueError('Invalid view_id')
        view = next((v for v in views if isinstance(v, dict) and v.get('id') == view_id), None)
        if view is None:
            raise ValueError('Unknown view')
        if filters is None:
            filters = view.get('filters')
            if filter_match is None:
                filter_match = view.get('filter_match', 'and')
        if sorts is None:
            sorts = view.get('sorts')
        if group_by is None:
            group_by = view.get('group_by')
        if date_property_id is None:
            date_property_id = view.get('date_property_id')
    if filter_match is None:
        filter_match = 'and'
    if filter_match not in ('and', 'or'):
        raise ValueError('Invalid filter_match')
    if q is not None:
        q = _plain_text(q, maximum=240, label='query') if q != '' else None
    clauses, match = _validate_filters(filters, prop_map, match=filter_match)
    sort_specs = _validate_sorts(sorts, prop_map)
    gb_pid = _validate_group_by(group_by, prop_map)
    date_pid = _validate_date_property(date_property_id, prop_map)
    if date_from is not None and not _valid_date_string(date_from):
        raise ValueError('Invalid date_from')
    if date_to is not None and not _valid_date_string(date_to):
        raise ValueError('Invalid date_to')
    if date_from is not None and date_to is not None and date_from > date_to:
        raise ValueError('Invalid date range')
    if (date_from is not None or date_to is not None) and date_pid is None:
        raise ValueError('date_property_id is required for a date range')
    if type(undated_only) is not bool:
        raise ValueError('undated_only must be a boolean')
    if undated_only and date_pid is None:
        raise ValueError('date_property_id is required for undated_only')
    if undated_only and (date_from is not None or date_to is not None):
        raise ValueError('undated_only cannot be combined with a date range')
    limit = _strict_int(limit, 'limit', minimum=1, maximum=500)
    offset = _strict_int(offset, 'offset', minimum=0)

    base_where = ['r.database_id=%s', 'r.workspace_id=%s']
    base_params = [did, wid]

    if q:
        conds = ['strpos(lower(r.title), lower(%s)) > 0']
        qparams = [q]
        for prop in props:
            if not isinstance(prop, dict) or not isinstance(prop.get('id'), str):
                continue
            pid = prop['id']
            ptype = prop.get('type')
            if ptype in ('text', 'url', 'select', 'date'):
                conds.append("(jsonb_typeof(r.values->%s)='string' AND strpos(lower(r.values->>%s), lower(%s)) > 0)")
                qparams.extend([pid, pid, q])
            elif ptype in ('number', 'checkbox'):
                json_type = 'boolean' if ptype == 'checkbox' else 'number'
                conds.append(
                    f"(jsonb_typeof(r.values->%s)='{json_type}' AND "
                    "strpos(lower(r.values->>%s), lower(%s)) > 0)"
                )
                qparams.extend([pid, pid, q])
            elif ptype == 'multi_select':
                conds.append("(jsonb_typeof(r.values->%s)='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE strpos(lower(e), lower(%s)) > 0))")
                qparams.extend([pid, pid, q])
        base_where.append('(' + ' OR '.join(conds) + ')')
        base_params.extend(qparams)

    if clauses:
        frags = []
        fparams = []
        for clause in clauses:
            sql, params = _clause_sql(clause['field'], clause['op'], clause['value'], prop_map)
            frags.append('(' + sql + ')')
            fparams.extend(params)
        joiner = ' AND ' if match == 'and' else ' OR '
        base_where.append('(' + joiner.join(frags) + ')')
        base_params.extend(fparams)

    if date_from is not None or date_to is not None:
        expr, dparams = _date_expr(date_pid)
        parts = []
        params_part = []
        if date_from is not None:
            parts.append(f'{expr} >= %s::date')
            params_part.extend(dparams + [date_from])
        if date_to is not None:
            parts.append(f'{expr} <= %s::date')
            params_part.extend(dparams + [date_to])
        base_where.append('(' + ' AND '.join(parts) + ')')
        base_params.extend(params_part)
    elif undated_only:
        expr, dparams = _date_expr(date_pid)
        base_where.append(f'({expr} IS NULL)')
        base_params.extend(dparams)

    total_row = c.execute(
        'SELECT count(*) AS n FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s',
        (did, wid),
    ).fetchone()
    row_count = int(total_row['n'])

    group_totals = []
    if gb_pid:
        gexpr, gparams = _group_expr(gb_pid, prop_map)
        base_sql = ' AND '.join(base_where)
        grouped = c.execute(
            f"SELECT {gexpr} AS key, count(*) AS n FROM database_rows r WHERE {base_sql} "
            'GROUP BY 1 ORDER BY 1 NULLS LAST',
            gparams + base_params,
        ).fetchall()
        group_totals = [{'key': r['key'], 'count': int(r['n'])} for r in grouped]

    final_where = list(base_where)
    final_params = list(base_params)
    if group_key is not _UNSET:
        if not gb_pid:
            raise ValueError('group_key requires group_by')
        gexpr, gparams = _group_expr(gb_pid, prop_map)
        if group_key is None:
            final_where.append(f'{gexpr} IS NULL')
            final_params.extend(gparams)
        else:
            if prop_map[gb_pid]['type'] == 'checkbox':
                if type(group_key) is not bool:
                    if group_key in ('true', 'false'):
                        group_key = group_key == 'true'
                    else:
                        raise ValueError('Invalid group_key')
            else:
                group_key = _plain_text(group_key, maximum=60, label='group_key')
            final_where.append(f'{gexpr} = %s')
            final_params.extend(gparams + [group_key])

    final_sql = ' AND '.join(final_where)
    matched_row = c.execute(
        f'SELECT count(*) AS n FROM database_rows r WHERE {final_sql}',
        final_params,
    ).fetchone()
    matched_count = int(matched_row['n'])

    order_parts = []
    order_params = []
    for spec in sort_specs:
        expr, params, is_text = _sort_expr(spec['field'], prop_map)
        direction = 'ASC' if spec['direction'] == 'asc' else 'DESC'
        if is_text:
            expr = f'{expr} COLLATE "C"'
        order_parts.append(f'{expr} {direction} NULLS LAST')
        order_params.extend(params)
    order_parts.extend(['r.position ASC', 'r.created ASC', 'r.id ASC'])

    rows = c.execute(
        f'SELECT r.* FROM database_rows r WHERE {final_sql} '
        f'ORDER BY {", ".join(order_parts)} LIMIT %s OFFSET %s',
        final_params + order_params + [limit + 1, offset],
    ).fetchall()
    has_more = len(rows) > limit or offset + min(len(rows), limit) < matched_count
    page_rows = rows[:limit]
    return {
        'rows': page_rows,
        'properties': props,
        'row_count': row_count,
        'matched_count': matched_count,
        'group_totals': group_totals,
        'has_more': has_more,
        'page_size': limit,
        'offset': offset,
        'rev': int(drow['rev']),
        'content_rev': int(drow['content_rev']),
        'views': views,
        'default_view_id': default_view_id,
        'group_by': gb_pid,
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


def _validate_option_remaps(raw, new_props):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError('option_remaps must be an object')
    new_map = {p['id']: p for p in new_props}
    out = {}
    for pid, mapping in raw.items():
        if not isinstance(pid, str) or pid not in new_map:
            raise ValueError('Unknown option remap property')
        prop = new_map[pid]
        if prop['type'] not in ('select', 'multi_select'):
            raise ValueError('Option remap requires a select property')
        if not isinstance(mapping, dict):
            raise ValueError('Invalid option remap')
        new_opts = _option_set(prop)
        clean = {}
        for old_val, new_val in mapping.items():
            if not isinstance(old_val, str) or not 1 <= len(old_val) <= 60 or '\x00' in old_val:
                raise ValueError('Invalid option remap source')
            if new_val is None:
                clean[old_val] = None
            else:
                if not isinstance(new_val, str) or len(new_val) > 60 or '\x00' in new_val:
                    raise ValueError('Invalid option remap target')
                if new_opts and new_val not in new_opts:
                    raise ValueError('Invalid option remap target')
                clean[old_val] = new_val
        out[pid] = clean
    return out


def _schema_rewrite_condition(old_props, new_props, option_maps):
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    removed_ids = [pid for pid in old_map if pid not in new_map]
    parts = []
    params = []
    if removed_ids:
        parts.append('r.values ?| %s::text[]')
        params.append(removed_ids)
    for pid, mapping in option_maps.items():
        keys = list(mapping.keys())
        if not keys:
            continue
        prop = new_map.get(pid)
        if not prop:
            continue
        if prop['type'] == 'select':
            parts.append("(jsonb_typeof(r.values->%s)='string' AND (r.values->>%s) = ANY(%s::text[]))")
            params.extend([pid, pid, keys])
        elif prop['type'] == 'multi_select':
            parts.append("(jsonb_typeof(r.values->%s)='array' AND EXISTS "
                         "(SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])))")
            params.extend([pid, pid, keys])
    if not parts:
        return None, [], removed_ids, old_map, new_map
    return '(' + ' OR '.join(parts) + ')', params, removed_ids, old_map, new_map


def _prepare_schema_transition(c, did, wid, old_props, new_props, option_remaps, *, lock):
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    option_maps = _validate_option_remaps(option_remaps, new_props)

    # Added property IDs must not revive values left at rest by earlier removed keys.
    for pid in new_map:
        if pid not in old_map:
            row = c.execute(
                'SELECT 1 FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s '
                'AND r.values ? %s LIMIT 1',
                (did, wid, pid),
            ).fetchone()
            if row:
                raise HTTPException(409, 'property_id_in_use')

    for pid, old_prop in old_map.items():
        if pid not in new_map:
            continue
        new_prop = new_map[pid]
        if old_prop.get('type') != new_prop.get('type'):
            row = c.execute(
                'SELECT 1 FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s '
                'AND r.values ? %s LIMIT 1',
                (did, wid, pid),
            ).fetchone()
            if row:
                raise HTTPException(409, 'type_change_requires_remap')
            option_maps.pop(pid, None)
            continue
        if new_prop['type'] in ('select', 'multi_select'):
            old_vals = _option_set(old_prop)
            new_vals = _option_set(new_prop)
            mapping = option_maps.get(pid, {})
            removed = [v for v in old_vals if v not in new_vals]
            unmapped = [v for v in removed if v not in mapping]
            if unmapped:
                if new_prop['type'] == 'select':
                    row = c.execute(
                        "SELECT 1 FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s "
                        "AND jsonb_typeof(r.values->%s)='string' AND (r.values->>%s) = ANY(%s::text[]) LIMIT 1",
                        (did, wid, pid, pid, unmapped),
                    ).fetchone()
                else:
                    row = c.execute(
                        "SELECT 1 FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s "
                        "AND jsonb_typeof(r.values->%s)='array' AND EXISTS (SELECT 1 FROM "
                        "jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])) LIMIT 1",
                        (did, wid, pid, pid, unmapped),
                    ).fetchone()
                if row:
                    raise HTTPException(409, 'option_remap_required')
            if not mapping:
                option_maps.pop(pid, None)

    condition, cond_params, removed_ids, old_map, new_map = _schema_rewrite_condition(old_props, new_props, option_maps)
    rewrite_rows = []
    if condition:
        suffix = ' FOR UPDATE' if lock else ''
        candidates = c.execute(
            f'SELECT r.id, r.values, r.rev FROM database_rows r '
            f'WHERE r.database_id=%s AND r.workspace_id=%s AND {condition} '
            f'ORDER BY r.id LIMIT 501{suffix}',
            [did, wid] + cond_params,
        ).fetchall()
        if len(candidates) > MAX_REWRITE_ROWS:
            raise HTTPException(409, 'schema_rewrite_too_large')
        for row in candidates:
            values = row['values'] if isinstance(row['values'], dict) else {}
            new_values = _rewrite_row_values(values, removed_ids, option_maps, new_map)
            if new_values != values:
                rewrite_rows.append({'id': str(row['id']), 'rev': int(row['rev']), 'values': new_values})
    return {
        'removed_ids': removed_ids,
        'option_maps': option_maps,
        'rewrite_rows': rewrite_rows,
    }


def _rewrite_row_values(values, removed_ids, option_maps, new_map):
    out = dict(values) if isinstance(values, dict) else {}
    for pid in removed_ids:
        out.pop(pid, None)
    for pid, mapping in option_maps.items():
        if not mapping or pid not in out:
            continue
        prop = new_map.get(pid)
        if not prop:
            continue
        val = out[pid]
        if prop['type'] == 'select':
            if isinstance(val, str) and val in mapping:
                target = mapping[val]
                if target is None:
                    out.pop(pid, None)
                else:
                    out[pid] = target
        elif prop['type'] == 'multi_select':
            if isinstance(val, list):
                changed = False
                new_list = []
                seen = set()
                for item in val:
                    if isinstance(item, str) and item in mapping:
                        changed = True
                        mapped = mapping[item]
                        if mapped is None:
                            continue
                        item = mapped
                    if isinstance(item, str):
                        if item in seen:
                            changed = True
                            continue
                        seen.add(item)
                    new_list.append(item)
                if changed:
                    out[pid] = new_list
    return out


def _rewrite_views_for_schema(views, old_props, new_props, option_remaps):
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    option_maps = _validate_option_remaps(option_remaps, new_props)
    rewritten = []
    for view in views:
        if not isinstance(view, dict):
            continue
        v = json.loads(json.dumps(view))
        v['visible_properties'] = [pid for pid in v.get('visible_properties', []) if pid in new_map]
        v['widths'] = {k: w for k, w in (v.get('widths') or {}).items() if k == 'title' or k in new_map}
        new_filters = []
        for clause in v.get('filters') or []:
            ref = clause.get('field') if isinstance(clause, dict) else None
            if not isinstance(ref, dict) or ref.get('kind') != 'property':
                new_filters.append(clause)
                continue
            pid = ref.get('id')
            if pid not in new_map:
                continue
            op = clause.get('op')
            value = clause.get('value')
            mapping = option_maps.get(pid)
            if mapping and op in ('equals', 'not_equals') and value in mapping:
                target = mapping[value]
                if target is None:
                    continue
                clause = {**clause, 'value': target}
            elif mapping and op in ('in', 'any', 'all') and isinstance(value, list):
                mapped = []
                for item in value:
                    if item in mapping:
                        target = mapping[item]
                        if target is None:
                            continue
                        item = target
                    if item not in mapped:
                        mapped.append(item)
                if not mapped:
                    continue
                clause = {**clause, 'value': mapped}
            new_filters.append(clause)
        v['filters'] = new_filters
        v['sorts'] = [s for s in (v.get('sorts') or []) if isinstance(s, dict)
                      and isinstance(s.get('field'), dict)
                      and (s['field'].get('kind') != 'property' or s['field'].get('id') in new_map)]
        if isinstance(v.get('group_by'), str) and v['group_by'] not in new_map:
            v['group_by'] = None
        elif isinstance(v.get('group_by'), dict) and v['group_by'].get('id') not in new_map:
            v['group_by'] = None
        if v.get('date_property_id') not in (None, ''):
            pid = v.get('date_property_id')
            if isinstance(pid, dict):
                pid = pid.get('id')
            if pid not in new_map or new_map[pid].get('type') != 'date':
                if v.get('kind') == 'calendar':
                    raise HTTPException(409, 'view_dependency')
                v['date_property_id'] = None
        try:
            validated = _validate_views([v], new_props)
        except ValueError:
            raise HTTPException(409, 'option_remap_required') from None
        rewritten.append(validated[0])
    return rewritten


def _resolve_views_on_update(cur, body, next_props, rewritten_stored_views, lang='ko'):
    stored = rewritten_stored_views if rewritten_stored_views is not None else (
        cur.get('views') if isinstance(cur.get('views'), list) else []
    )
    default_id = cur.get('default_view_id')
    default_col = body.get('default_view', cur.get('default_view'))
    if default_col not in VIEW_TYPES:
        raise ValueError('Invalid default_view')

    supplied_views = None
    if 'views' in body:
        supplied_views = _validate_views(body.get('views'), next_props, lang)
        stored = supplied_views
        default_id = None if supplied_views else default_id

    if 'views' in body:
        # Re-evaluate default selection against the explicitly supplied list.
        if stored:
            ids = [v['id'] for v in stored]
            if 'default_view_id' in body and body.get('default_view_id') is not None:
                candidate = body.get('default_view_id')
                if not isinstance(candidate, str) or candidate not in ids:
                    raise ValueError('Invalid default_view_id')
                default_id = candidate
            elif default_id not in ids:
                match = next((v['id'] for v in stored if v['kind'] == default_col), None)
                default_id = match if match is not None else ids[0]
        else:
            default_id = None

    if 'default_view' in body and 'default_view_id' not in body:
        default_col = body.get('default_view')
        if default_col not in VIEW_TYPES:
            raise ValueError('Invalid default_view')
        if stored:
            match = next((v['id'] for v in stored if v.get('kind') == default_col), None)
            if match is not None:
                default_id = match
        else:
            default_id = None

    if 'default_view_id' in body and 'views' not in body:
        candidate = body.get('default_view_id')
        if not stored:
            if candidate is None:
                candidate = 'legacy-' + default_col
            if not isinstance(candidate, str):
                raise ValueError('Invalid default_view_id')
            derived = _derive_virtual_views(next_props, default_col, lang)
            ids = {v['id'] for v in derived}
            if candidate not in ids:
                raise ValueError('Invalid default_view_id')
            materialized = [{**v, 'id': 'view-' + v['kind']} for v in derived]
            stored = materialized
            default_id = 'view-' + candidate.removeprefix('legacy-')
        else:
            if candidate is None:
                candidate = next((v['id'] for v in stored if v.get('kind') == default_col), stored[0]['id'])
            ids = [v.get('id') for v in stored]
            if not isinstance(candidate, str) or candidate not in ids:
                raise ValueError('Invalid default_view_id')
            default_id = candidate

    if stored:
        ids = [v.get('id') for v in stored]
        if default_id not in ids:
            match = next((v['id'] for v in stored if v.get('kind') == default_col), None)
            default_id = match if match is not None else ids[0]
        chosen = next((v for v in stored if v.get('id') == default_id), None)
        chosen_kind = chosen.get('kind') if chosen else default_col
        default_col = chosen_kind if chosen_kind in VIEW_TYPES else 'table'
    else:
        default_id = None

    return stored, default_id, default_col


def _plan_database_update(c, did, wid, cur, body, lang, *, lock):
    old_props = cur['properties'] if isinstance(cur['properties'], list) else []
    next_name = _db_name(body['name']) if 'name' in body else cur['name']
    next_icon = _strict_icon(body['icon'], 'icon') if 'icon' in body else cur['icon']
    next_desc = _db_description(body['description']) if 'description' in body else cur['description']
    if 'default_view' in body and body.get('default_view') not in VIEW_TYPES:
        raise ValueError('Invalid default_view')
    if 'properties' in body:
        next_props = validate_properties(body['properties'])
        transition = _prepare_schema_transition(
            c, did, wid, old_props, next_props, body.get('option_remaps'), lock=lock,
        )
    else:
        if 'option_remaps' in body:
            raise ValueError('option_remaps requires properties')
        next_props = old_props
        transition = {'removed_ids': [], 'option_maps': {}, 'rewrite_rows': []}
    stored = cur.get('views') if isinstance(cur.get('views'), list) else []
    if stored:
        if 'properties' in body and 'views' not in body:
            rewritten = _rewrite_views_for_schema(stored, old_props, next_props, body.get('option_remaps'))
        else:
            rewritten = stored
    else:
        rewritten = []
    views, default_view_id, default_view_col = _resolve_views_on_update(
        cur, body, next_props, rewritten, lang,
    )
    return {
        'name': next_name,
        'icon': next_icon,
        'description': next_desc,
        'properties': next_props,
        'views': views,
        'default_view_id': default_view_id,
        'default_view': default_view_col,
        'rewrite_rows': transition['rewrite_rows'],
        'requires_content_rev': bool(transition['rewrite_rows']),
    }


def register_databases_api(app, current, write_guard):
    @app.get('/api/databases')
    def list_databases(row=Depends(current), response: Response = None, limit: int = 100, offset: int = 0, lang: str = 'ko'):
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('limit must be 1–100')
        if type(offset) is not int or offset < 0 or offset > 1_000_000:
            raise ValueError('Invalid offset')
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        wid = row['scope'].principal.workspace_id
        with db() as c:
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, row['scope'].principal.user_id),
            ).fetchone():
                if response is not None:
                    response.headers['X-Databases-Has-More'] = 'false'
                return []
            rows = c.execute(
                """SELECT d.*, (SELECT count(*) FROM database_rows r
                                   WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id) AS row_count
                   FROM workspace_databases d
                   WHERE d.workspace_id=%s
                   ORDER BY d.updated DESC, d.name, d.id LIMIT %s OFFSET %s""",
                (wid, limit + 1, offset),
            ).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        if response is not None:
            response.headers['X-Databases-Has-More'] = 'true' if has_more else 'false'
            if has_more:
                response.headers['X-Databases-Next-Offset'] = str(offset + limit)
        return [_format_db(r, r['row_count'], lang) for r in rows]

    @app.post('/api/databases')
    def create_database(body: dict, row=Depends(write_guard)):
        reject_nul(body)
        if not isinstance(body, dict):
            raise ValueError('Invalid database payload')
        allowed = {
            'name', 'icon', 'description', 'template', 'default_view', 'properties',
            'seed_samples', 'lang', 'views', 'default_view_id', 'create_pages',
        }
        if set(body.keys()) - allowed:
            raise ValueError('Unknown database field')
        scope = row['scope']
        wid = scope.principal.workspace_id
        name = _db_name(body.get('name', ''))
        lang = body.get('lang', 'ko')
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        template_key = body['template'] if 'template' in body else 'tasks'
        tpl = _template_for(lang, template_key)
        icon = _strict_icon(body.get('icon') if body.get('icon') is not None else tpl['icon'], 'icon')
        description = _db_description(body.get('description', ''))
        default_view = body.get('default_view') or tpl['default_view']
        if default_view not in VIEW_TYPES:
            raise ValueError('Invalid default_view')
        properties = validate_properties(body.get('properties', tpl['properties']))
        seed = body.get('seed_samples', True)
        if type(seed) is not bool:
            raise ValueError('seed_samples must be a boolean')
        create_pages = body.get('create_pages', False)
        if type(create_pages) is not bool:
            raise ValueError('create_pages must be a boolean')
        stored_views = []
        default_view_id = None
        default_view_col = default_view
        if 'views' in body:
            stored_views = _validate_views(body.get('views'), properties, lang)
            if stored_views:
                if 'default_view_id' in body and body.get('default_view_id') is not None:
                    candidate = body.get('default_view_id')
                    ids = [v['id'] for v in stored_views]
                    if not isinstance(candidate, str) or candidate not in ids:
                        raise ValueError('Invalid default_view_id')
                    default_view_id = candidate
                else:
                    default_view_id = next((v['id'] for v in stored_views if v['kind'] == default_view_col), stored_views[0]['id'])
                chosen = next((v for v in stored_views if v['id'] == default_view_id), None)
                if chosen and chosen['kind'] not in VIEW_TYPES:
                    default_view_col = 'table'
                elif chosen:
                    default_view_col = chosen['kind']
        else:
            default_view_id = None
        seed_task_tags = False
        if seed and template_key == 'tasks':
            tags_prop = next(
                (p for p in properties if isinstance(p, dict) and p.get('id') == 'tags'),
                None,
            )
            if isinstance(tags_prop, dict) and tags_prop.get('type') == 'multi_select':
                allowed_tags = {
                    o.get('value') for o in (tags_prop.get('options') or [])
                    if isinstance(o, dict) and isinstance(o.get('value'), str)
                }
                seed_task_tags = True
                for sample in tpl.get('sample_rows', []):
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
        sample_rows = tpl.get('sample_rows', []) if seed else []
        prepared = []
        for sample in sample_rows:
            sample_values = sample.get('values', {})
            if (
                template_key == 'tasks'
                and not seed_task_tags
                and isinstance(sample_values, dict)
                and 'tags' in sample_values
            ):
                sample_values = {
                    key: value for key, value in sample_values.items() if key != 'tags'
                }
            vals = validate_row_values(sample_values, properties)
            title = title_ok(sample['title'])
            prepared.append({
                'row_id': str(uuid.uuid4()),
                'note_id': str(uuid.uuid4()) if create_pages else None,
                'title': title,
                'body': _summary_body(name, _visible_values(vals, properties), properties) if create_pages else None,
                'icon': sample.get('icon', ''),
                'cover': sample.get('cover', ''),
                'vals': vals,
            })
        if create_pages:
            with db() as c:
                scope.authenticate(c)
                scope.can_create(c)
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
                rec = c.execute(
                    """INSERT INTO workspace_databases(id,workspace_id,name,icon,description,properties,
                                                        default_view,views,default_view_id,created_by)
                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s) RETURNING *""",
                    (did, wid, name, icon, description, json.dumps(properties, ensure_ascii=False),
                     default_view_col, json.dumps(stored_views, ensure_ascii=False), default_view_id,
                     scope.principal.user_id),
                ).fetchone()
                for idx, item in enumerate(prepared):
                    store.commit_uploaded_note(
                        item['title'], item['body'], pages[idx]['key'],
                        connection=c, new_note_id=item['note_id'],
                        acquire_lock=False, stamp_scope=False, scope=scope,
                    )
                    c.execute(
                        """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                           VALUES(%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                        (item['row_id'], did, wid, item['note_id'], item['title'],
                         item['icon'], item['cover'], json.dumps(item['vals'], ensure_ascii=False), idx),
                    )
                return rec

            rec = _commit_linked_pages(scope, pages, apply, 'policy_lock_create_database')
        else:
            with mutation(scope, False) as c:
                scope.can_create(c)
                rec = c.execute(
                    """INSERT INTO workspace_databases(id,workspace_id,name,icon,description,properties,
                                                        default_view,views,default_view_id,created_by)
                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s) RETURNING *""",
                    (did, wid, name, icon, description, json.dumps(properties, ensure_ascii=False),
                     default_view_col, json.dumps(stored_views, ensure_ascii=False), default_view_id,
                     scope.principal.user_id),
                ).fetchone()
                for idx, item in enumerate(prepared):
                    c.execute(
                        """INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                           VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                        (item['row_id'], did, wid, item['title'], item['icon'], item['cover'],
                         json.dumps(item['vals'], ensure_ascii=False), idx),
                    )
        return _format_db(rec, len(prepared), lang)

    @app.get('/api/databases/{db_id}')
    def get_database(db_id: str, page: int = 1, row=Depends(current), lang: str = 'ko'):
        did = identifier(db_id)
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        if type(page) is not int or page < 1:
            raise ValueError('Invalid page')
        wid = row['scope'].principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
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
            count = c.execute(
                'SELECT count(*) AS n FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()['n']
            page = min(max(1, page), max(1, (count + 499) // 500))
            items = c.execute(
                '''SELECT * FROM database_rows WHERE database_id=%s AND workspace_id=%s
                   ORDER BY position, created, id LIMIT 500 OFFSET %s''',
                (did, wid, (page - 1) * 500),
            ).fetchall()
            readable = _readable_note_ids(row['scope'], c)
        props = drow['properties'] if isinstance(drow['properties'], list) else []
        return {
            'database': _format_db(drow, count, lang),
            'rows': [_format_row(r, props, readable) for r in items],
            'page': page,
        }

    @app.put('/api/databases/{db_id}')
    def update_database(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid database update payload')
        allowed = {
            'name', 'icon', 'description', 'default_view', 'properties', 'expected_properties',
            'expected_rev', 'expected_content_rev', 'views', 'default_view_id', 'option_remaps', 'lang',
        }
        if set(body.keys()) - allowed:
            raise ValueError('Unknown database field')
        _require_rev(body, 'expected_rev')
        if 'expected_content_rev' in body:
            _strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
        lang = body.get('lang', 'ko')
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        scope = row['scope']
        wid = scope.principal.workspace_id

        with db() as c:
            scope.member(c)
            cur = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Database not found')
            if 'expected_properties' in body and body.get('expected_properties') != cur['properties']:
                raise HTTPException(409, 'Properties changed. Reload before editing.')
            if int(cur['rev']) != body['expected_rev']:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before editing.')
            pre = _plan_database_update(c, did, wid, cur, body, lang, lock=False)
            if pre['requires_content_rev'] and 'expected_content_rev' not in body:
                raise ValueError('expected_content_rev is required for schema rewrites')

        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Database not found')
            if 'expected_properties' in body and body.get('expected_properties') != cur['properties']:
                raise HTTPException(409, 'Properties changed. Reload before editing.')
            if int(cur['rev']) != body['expected_rev']:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before editing.')
            plan = _plan_database_update(c, did, wid, cur, body, lang, lock=True)
            if plan['rewrite_rows'] and 'expected_content_rev' not in body:
                raise ValueError('expected_content_rev is required for schema rewrites')
            for item in plan['rewrite_rows']:
                updated = c.execute(
                    """UPDATE database_rows SET values=%s::jsonb, rev=rev+1, updated=now()
                       WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                    (json.dumps(item['values'], ensure_ascii=False), item['id'], did, wid, item['rev']),
                ).fetchone()
                if not updated:
                    raise HTTPException(409, 'Row changed; reload before editing.')
            increment = 1 if plan['rewrite_rows'] else 0
            rec = c.execute(
                """UPDATE workspace_databases
                   SET name=%s, icon=%s, description=%s, properties=%s::jsonb,
                       default_view=%s, views=%s::jsonb, default_view_id=%s,
                       rev=rev+1, content_rev=content_rev+%s, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING *""",
                (plan['name'], plan['icon'], plan['description'], json.dumps(plan['properties'], ensure_ascii=False),
                 plan['default_view'], json.dumps(plan['views'], ensure_ascii=False), plan['default_view_id'],
                 increment, did, wid, body['expected_rev']),
            ).fetchone()
            if not rec:
                raise HTTPException(409, 'Database changed; reload before editing.')
        return _format_db(rec, None, lang)

    @app.delete('/api/databases/{db_id}')
    def delete_database(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict) or set(body.keys()) - {'expected_rev', 'expected_content_rev'}:
            raise ValueError('Invalid database delete payload')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_content_rev = _require_rev(body, 'expected_content_rev')
        scope = row['scope']
        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT rev, content_rev FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, scope.principal.workspace_id),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Database not found')
            if int(cur['rev']) != expected_rev or int(cur['content_rev']) != expected_content_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            deleted = c.execute(
                'DELETE FROM workspace_databases WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                (did, scope.principal.workspace_id, expected_rev),
            ).fetchone()
            if not deleted:
                raise HTTPException(409, 'Database changed; reload before editing.')
        return {'ok': True}

    @app.post('/api/databases/{db_id}/query')
    def query_database(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid query payload')
        allowed = {
            'view_id', 'page', 'limit', 'q', 'filters', 'filter_match', 'sorts',
            'group_by', 'group_key', 'date_property_id', 'date_from', 'date_to',
            'undated_only', 'expected_rev', 'expected_content_rev', 'lang',
        }
        if set(body.keys()) - allowed:
            raise ValueError('Unknown query field')
        if 'expected_rev' in body:
            _strict_rev(body.get('expected_rev'), 'expected_rev')
        if 'expected_content_rev' in body:
            _strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
        page = body.get('page', 1)
        _strict_int(page, 'page', minimum=1)
        limit = body.get('limit', 50)
        _strict_int(limit, 'limit', minimum=1, maximum=500)
        lang = body.get('lang', 'ko')
        if lang not in ('ko', 'en'):
            raise ValueError('Invalid lang')
        filter_match = body.get('filter_match')
        if filter_match is not None and filter_match not in ('and', 'or'):
            raise ValueError('Invalid filter_match')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.member(c)
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if 'expected_rev' in body and int(drow['rev']) != body['expected_rev']:
                raise HTTPException(409, 'Database changed; reload before querying.')
            if 'expected_content_rev' in body and int(drow['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before querying.')
            group_key = body['group_key'] if 'group_key' in body else _UNSET
            result = run_database_query(
                c, scope, drow,
                view_id=body.get('view_id'),
                q=body.get('q'),
                filters=body.get('filters'),
                filter_match=filter_match,
                sorts=body.get('sorts'),
                group_by=body.get('group_by'),
                group_key=group_key,
                date_property_id=body.get('date_property_id'),
                date_from=body.get('date_from'),
                date_to=body.get('date_to'),
                undated_only=body.get('undated_only', False),
                limit=limit,
                offset=(page - 1) * limit,
                lang=lang,
            )
            readable = _readable_note_ids(scope, c)
        props = result['properties']
        return {
            'database': _format_db(drow, result['row_count'], lang),
            'rows': [_format_row(r, props, readable) for r in result['rows']],
            'page': page,
            'page_size': limit,
            'limit': limit,
            'row_count': result['row_count'],
            'matched_count': result['matched_count'],
            'has_more': result['has_more'],
            'group_totals': result['group_totals'],
            'rev': result['rev'],
            'content_rev': result['content_rev'],
        }

    @app.post('/api/databases/{db_id}/rows')
    def create_row(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid row payload')
        allowed = {'title', 'icon', 'cover', 'values', 'expected_db_rev', 'create_page'}
        if set(body.keys()) - allowed:
            raise ValueError('Unknown row field')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        create_page = body.get('create_page', False)
        if type(create_page) is not bool:
            raise ValueError('create_page must be a boolean')
        if create_page:
            if 'title' not in body:
                title = title_ok('제목 없음')
            elif not isinstance(body.get('title'), str):
                raise ValueError('Invalid row title')
            else:
                title = title_ok(body.get('title'))
        else:
            title = _row_title(body.get('title'), default='제목 없음')
        icon = _strict_icon(body.get('icon', ''))
        cover = _strict_cover(body.get('cover', ''))
        values = body.get('values', {})
        if not isinstance(values, dict):
            raise ValueError('Row values must be an object')
        scope = row['scope']
        wid = scope.principal.workspace_id
        if not create_page:
            with mutation(scope, False) as c:
                scope.can_create(c)
                drow = c.execute(
                    'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                    (did, wid),
                ).fetchone()
                if not drow:
                    raise HTTPException(404, 'Database not found')
                if int(drow['rev']) != expected_db_rev:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                props = drow['properties'] if isinstance(drow['properties'], list) else []
                vals = validate_row_values(values, props)
                pos_row = c.execute(
                    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                    (did, wid),
                ).fetchone()
                rid = str(uuid.uuid4())
                rec = c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                    (rid, did, wid, title, icon, cover, json.dumps(vals, ensure_ascii=False), int(pos_row['next_pos'])),
                ).fetchone()
                touched = c.execute(
                    """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                    (did, wid, expected_db_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                readable = _readable_note_ids(scope, c)
            return _format_row(rec, props, readable)
        with db() as c:
            scope.authenticate(c)
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            vals = validate_row_values(values, props)
            summary_body = _summary_body(drow['name'], _visible_values(vals, props), props)
        note_id = str(uuid.uuid4())
        row_id = str(uuid.uuid4())
        pages = [{
            'note_id': note_id,
            'title': title,
            'body': summary_body,
            'icon': icon,
            'cover': cover,
        }]

        def apply(c):
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            vals = validate_row_values(values, props)
            if _summary_body(drow['name'], _visible_values(vals, props), props) != summary_body:
                raise HTTPException(409, 'Database changed; reload before editing.')
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            store.commit_uploaded_note(
                title, summary_body, pages[0]['key'],
                connection=c, new_note_id=note_id, acquire_lock=False,
                stamp_scope=False, scope=scope,
            )
            rec = c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                (row_id, did, wid, note_id, title, icon, cover,
                 json.dumps(vals, ensure_ascii=False), int(pos_row['next_pos'])),
            ).fetchone()
            touched = c.execute(
                """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            return rec, props, _readable_note_ids(scope, c)

        rec, props, readable = _commit_linked_pages(scope, pages, apply, 'policy_lock_create_row')
        return _format_row(rec, props, readable)

    @app.put('/api/databases/{db_id}/rows/{row_id}')
    def update_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid row update payload')
        allowed = {'title', 'icon', 'cover', 'values', 'expected_rev', 'expected_db_rev', 'before_row_id', 'expected_content_rev'}
        if set(body.keys()) - allowed:
            raise ValueError('Unknown row field')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        if 'expected_content_rev' in body:
            _strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
        is_move = 'before_row_id' in body
        before_row_id = None
        if is_move:
            if 'expected_content_rev' not in body:
                raise ValueError('expected_content_rev is required for moves')
            if body.get('before_row_id') is not None:
                before_row_id = identifier(body.get('before_row_id'))
                if before_row_id == rid:
                    raise ValueError('before_row_id cannot be the row itself')
        if 'values' in body and not isinstance(body.get('values'), dict):
            raise ValueError('Row values must be an object')
        if 'title' in body and not isinstance(body.get('title'), str):
            raise ValueError('Invalid row title')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if is_move and int(drow['content_rev']) != body.get('expected_content_rev'):
                raise HTTPException(409, 'Database content changed; reload before editing.')
            cur = c.execute(
                'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s FOR UPDATE',
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            if int(cur['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            prop_map = {p['id']: p for p in props if isinstance(p, dict) and isinstance(p.get('id'), str)}
            next_title = cur['title'] if 'title' not in body else _row_title(body.get('title'), current=cur['title'])
            next_icon = cur['icon'] if 'icon' not in body else _strict_icon(body.get('icon'))
            next_cover = cur['cover'] if 'cover' not in body else _strict_cover(body.get('cover'))
            stored_values = dict(cur['values']) if isinstance(cur['values'], dict) else {}
            if 'values' in body:
                changes = _validate_row_patch(body.get('values'), props)
                for k, v in changes.items():
                    if v is None:
                        stored_values.pop(k, None)
                    else:
                        stored_values[k] = v
            next_pos = int(cur['position'])
            other_updates = []
            if is_move:
                ordered = c.execute(
                    '''SELECT id, rev, position FROM database_rows
                       WHERE database_id=%s AND workspace_id=%s
                       ORDER BY position, created, id FOR UPDATE''',
                    (did, wid),
                ).fetchall()
                ids = [str(r['id']) for r in ordered]
                if before_row_id is not None and before_row_id not in ids:
                    raise HTTPException(404, 'Row not found')
                ids = [x for x in ids if x != rid]
                if before_row_id is None:
                    ids.append(rid)
                else:
                    ids.insert(ids.index(before_row_id), rid)
                positions = {x: i for i, x in enumerate(ids)}
                next_pos = positions[rid]
                for r in ordered:
                    other = str(r['id'])
                    if other == rid:
                        continue
                    old_pos = int(r['position'])
                    new_pos = positions[other]
                    if new_pos != old_pos:
                        other_updates.append((new_pos, other, int(r['rev'])))
            rec = c.execute(
                """UPDATE database_rows
                   SET title=%s, icon=%s, cover=%s, values=%s::jsonb, position=%s,
                       rev=rev+1, updated=now()
                   WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING *""",
                (next_title, next_icon, next_cover, json.dumps(stored_values, ensure_ascii=False),
                 next_pos, rid, did, wid, expected_rev),
            ).fetchone()
            if not rec:
                raise HTTPException(409, 'Row changed; reload before editing.')
            for new_pos, other_id, other_rev in other_updates:
                updated = c.execute(
                    """UPDATE database_rows SET position=%s, rev=rev+1, updated=now()
                       WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                    (new_pos, other_id, did, wid, other_rev),
                ).fetchone()
                if not updated:
                    raise HTTPException(409, 'Row changed; reload before editing.')
            touched = c.execute(
                """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            readable = _readable_note_ids(scope, c)
        return _format_row(rec, props, readable)

    @app.post('/api/databases/{db_id}/rows/{row_id}/duplicate')
    def duplicate_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict) or set(body.keys()) - {'expected_rev', 'expected_db_rev', 'create_page'}:
            raise ValueError('Invalid duplicate payload')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        create_page = body.get('create_page', False)
        if type(create_page) is not bool:
            raise ValueError('create_page must be a boolean')
        scope = row['scope']
        wid = scope.principal.workspace_id
        if not create_page:
            with mutation(scope, False) as c:
                scope.can_create(c)
                drow = c.execute(
                    'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                    (did, wid),
                ).fetchone()
                if not drow:
                    raise HTTPException(404, 'Database not found')
                if int(drow['rev']) != expected_db_rev:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                cur = c.execute(
                    'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s FOR UPDATE',
                    (rid, did, wid),
                ).fetchone()
                if not cur:
                    raise HTTPException(404, 'Row not found')
                if int(cur['rev']) != expected_rev:
                    raise HTTPException(409, 'Row changed; reload before editing.')
                pos_row = c.execute(
                    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                    (did, wid),
                ).fetchone()
                new_id = str(uuid.uuid4())
                props = drow['properties'] if isinstance(drow['properties'], list) else []
                rec = c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,NULL,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                    (new_id, did, wid, cur['title'], cur['icon'], cur['cover'],
                     json.dumps(cur['values'] if isinstance(cur['values'], dict) else {}, ensure_ascii=False),
                     int(pos_row['next_pos'])),
                ).fetchone()
                touched = c.execute(
                    """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                    (did, wid, expected_db_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                readable = _readable_note_ids(scope, c)
            return _format_row(rec, props, readable)
        with db() as c:
            scope.authenticate(c)
            scope.can_create(c)
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            cur = c.execute(
                'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s',
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            if int(cur['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            title = title_ok(cur['title'])
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            source_title = cur['title']
            source_values = cur['values'] if isinstance(cur['values'], dict) else {}
            summary_body = _summary_body(drow['name'], _visible_values(source_values, props), props)
            icon = cur['icon']
            cover = cur['cover']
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
            drow = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            cur = c.execute(
                'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s FOR UPDATE',
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            if int(cur['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            cur_values = cur['values'] if isinstance(cur['values'], dict) else {}
            props = drow['properties'] if isinstance(drow['properties'], list) else []
            if cur['title'] != source_title or cur_values != source_values:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if _summary_body(drow['name'], _visible_values(cur_values, props), props) != summary_body:
                raise HTTPException(409, 'Database changed; reload before editing.')
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            store.commit_uploaded_note(
                title, summary_body, pages[0]['key'],
                connection=c, new_note_id=note_id, acquire_lock=False,
                stamp_scope=False, scope=scope,
            )
            rec = c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *""",
                (new_id, did, wid, note_id, title, icon, cover,
                 json.dumps(source_values, ensure_ascii=False), int(pos_row['next_pos'])),
            ).fetchone()
            touched = c.execute(
                """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            return rec, props, _readable_note_ids(scope, c)

        rec, props, readable = _commit_linked_pages(scope, pages, apply, 'policy_lock_duplicate_row')
        return _format_row(rec, props, readable)

    @app.delete('/api/databases/{db_id}/rows/{row_id}')
    def delete_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict) or set(body.keys()) - {'expected_rev', 'expected_db_rev'}:
            raise ValueError('Invalid row delete payload')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            drow = c.execute(
                'SELECT rev, content_rev FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            deleted = c.execute(
                'DELETE FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                (rid, did, wid, expected_rev),
            ).fetchone()
            if not deleted:
                exists = c.execute(
                    'SELECT 1 FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s',
                    (rid, did, wid),
                ).fetchone()
                if not exists:
                    raise HTTPException(404, 'Row not found')
                raise HTTPException(409, 'Row changed; reload before editing.')
            touched = c.execute(
                """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
        return {'ok': True}

    @app.post('/api/databases/{db_id}/rows/{row_id}/open-page')
    def open_or_create_row_page(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict) or set(body.keys()) - {'expected_rev', 'expected_db_rev'}:
            raise ValueError('Invalid open-page payload')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id

        with db() as c:
            scope.member(c)
            cur = c.execute(
                """SELECT r.*, d.name AS db_name, d.properties AS db_props, d.rev AS db_rev
                   FROM database_rows r JOIN workspace_databases d
                     ON d.id=r.database_id AND d.workspace_id=r.workspace_id
                   WHERE r.id=%s AND r.database_id=%s AND r.workspace_id=%s""",
                (rid, did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Row not found')
            if int(cur['rev']) != expected_rev or int(cur['db_rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if cur['note_id']:
                ids = scope.ids(c)
                note = None
                if ids:
                    note = c.execute(
                        'SELECT id FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
                        (cur['note_id'], wid, list(ids)),
                    ).fetchone()
                if not note:
                    raise HTTPException(409, 'linked_page_unavailable')
                return {'note_id': str(note['id'])}
            scope.can_create(c)
            title = title_ok(cur['title'])
            props = cur['db_props'] if isinstance(cur['db_props'], list) else []
            vals = _visible_values(cur['values'] if isinstance(cur['values'], dict) else {}, props)
            summary_body = _summary_body(cur['db_name'], vals, props)
            icon = cur['icon']
            cover = cur['cover']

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
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s FOR UPDATE',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            cur2 = c.execute(
                'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s FOR UPDATE',
                (rid, did, wid),
            ).fetchone()
            if not cur2:
                raise HTTPException(404, 'Row not found')
            if int(cur2['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if cur2['note_id']:
                raise HTTPException(409, 'Row already has a linked page')
            if cur2['title'] != cur['title'] or cur2['values'] != cur['values']:
                raise HTTPException(409, 'Row changed; reload before editing.')
            store.commit_uploaded_note(
                title, summary_body, pages[0]['key'],
                connection=c, new_note_id=note_id, acquire_lock=False, stamp_scope=False,
                scope=scope,
            )
            updated_row = c.execute(
                """UPDATE database_rows SET note_id=%s, rev=rev+1, updated=now()
                   WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING rev""",
                (note_id, rid, did, wid, expected_rev),
            ).fetchone()
            if not updated_row:
                raise HTTPException(409, 'Row changed; reload before editing.')
            touched = c.execute(
                """UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev""",
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            return True

        _commit_linked_pages(scope, pages, apply, 'policy_lock_open_page')
        return {'note_id': note_id}
