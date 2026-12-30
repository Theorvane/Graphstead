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


def validate_cell_value(prop: dict, value, *, existing=_UNSET):
    ptype = prop['type']
    options = prop.get('options') if ptype in ('select', 'multi_select') and isinstance(prop.get('options'), list) else []
    option_values = {o.get('value') for o in options if isinstance(o, dict) and isinstance(o.get('value'), str)}
    existing_values = set()
    if isinstance(existing, list):
        existing_values = {item for item in existing if isinstance(item, str)}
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
            if option_values and item not in option_values and item not in existing_values:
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
            if not (isinstance(existing, str) and value == existing):
                raise ValueError('Unknown select option')
        _reject_label_chars(value)
        return value
    _reject_label_chars(value)
    return value


def validate_row_values(values, properties: list[dict], *, existing_values=None) -> dict:
    if values is None:
        return {}
    if not isinstance(values, dict):
        raise ValueError('Row values must be an object')
    by_id = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    existing_map = existing_values if isinstance(existing_values, dict) else {}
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
        existing = existing_map[k] if k in existing_map else _UNSET
        clean[k] = validate_cell_value(by_id[k], v, existing=existing)
    return clean


def _validate_row_patch(values, properties: list[dict], *, existing_values=None) -> dict:
    if not isinstance(values, dict):
        raise ValueError('Row values must be an object')
    by_id = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    existing_map = existing_values if isinstance(existing_values, dict) else {}
    changes = {}
    for k, v in values.items():
        if not isinstance(k, str):
            raise ValueError('Property keys must be strings')
        if '\x00' in k:
            raise ValueError('Invalid property key')
        if k not in by_id:
            raise ValueError(f'Unknown property id: {k}')
        existing = existing_map[k] if k in existing_map else _UNSET
        changes[k] = None if v is None else validate_cell_value(by_id[k], v, existing=existing)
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


def _property_rev(value, label='expected_rev'):
    return _strict_int(value, label, minimum=0, maximum=9223372036854775807)


def _json_equal(left, right):
    try:
        return json.dumps(left, sort_keys=True, ensure_ascii=False, separators=(',', ':')) == json.dumps(
            right, sort_keys=True, ensure_ascii=False, separators=(',', ':')
        )
    except (TypeError, ValueError):
        return False


def _normalize_note_icon(value):
    return _strict_icon(value).removeprefix('e:')


def _normalize_note_cover(value):
    return _strict_cover(value)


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
    raw_pos = row.get('visible_position') if hasattr(row, 'get') and row.get('visible_position') is not None else row['position']
    out = {
        'id': str(row['id']),
        'database_id': str(row['database_id']),
        'note_id': note_id,
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'values': values,
        'position': int(raw_pos),
        'rev': int(row.get('rev', 1)) if hasattr(row, 'get') else int(row['rev']),
        'created': row['created'],
        'updated': row['updated'],
    }
    if note_id and hasattr(row, 'get'):
        if row.get('note_rev') is not None:
            out['note_rev'] = int(row['note_rev'])
        if row.get('properties_rev') is not None:
            out['properties_rev'] = int(row['properties_rev'])
    return out


def _iso_stamp(value) -> str:
    from datetime import datetime, timezone
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    else:
        parsed = value
    if not isinstance(parsed, datetime):
        raise ValueError('Invalid timestamp')
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    parsed = parsed.astimezone(timezone.utc)
    return parsed.strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def _canonical_json(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _sha256_json(value) -> str:
    import hashlib
    return hashlib.sha256(_canonical_json(value).encode('utf-8')).hexdigest()


def effective_row_stamp(row, properties=None) -> str:
    """Stable stamp over the public effective row projection (shared by agent callers)."""
    props = properties if isinstance(properties, list) else []
    raw_values = row['values'] if isinstance(row['values'], dict) else {}
    values = _visible_values(raw_values, props) if properties is not None else raw_values
    raw_pos = row['visible_position'] if row.get('visible_position') is not None else row['position']
    return _sha256_json([
        str(row['workspace_id']), str(row['database_id']), str(row['id']),
        row['title'], row['icon'], row['cover'], values, int(raw_pos),
        int(row.get('rev') or 1),
        str(row['note_id']) if row.get('note_id') else None,
        int(row['note_rev']) if row.get('note_rev') is not None else None,
        int(row['properties_rev']) if row.get('properties_rev') is not None else 0,
        _iso_stamp(row['updated']),
    ])


def effective_schema_stamp(row, properties=None) -> str:
    props = properties if isinstance(properties, list) else (
        row['properties'] if isinstance(row['properties'], list) else []
    )
    views = row.get('views') if hasattr(row, 'get') else row['views']
    return _sha256_json([
        str(row['workspace_id']), str(row['id']), row['name'], row['icon'],
        row['description'], row['default_view'], props,
        int(row.get('rev') or 1), int(row.get('content_rev') or 1),
        views if isinstance(views, list) else [],
        row.get('default_view_id'), _iso_stamp(row['updated']),
    ])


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


_EFFECTIVE_ROWS_CTE = """
WITH effective_base AS (
    SELECT
        r.id,
        r.database_id,
        r.workspace_id,
        r.note_id,
        COALESCE(n.title, r.title) AS title,
        CASE WHEN n.id IS NOT NULL THEN n.icon ELSE r.icon END AS icon,
        CASE WHEN n.id IS NOT NULL THEN n.cover ELSE r.cover END AS cover,
        CASE WHEN r.note_id IS NOT NULL THEN COALESCE(np.properties, '{}'::jsonb) ELSE r.values END AS values,
        r.position,
        r.rev,
        r.created,
        CASE WHEN n.id IS NOT NULL THEN GREATEST(r.updated, n.updated, COALESCE(np.updated, r.updated)) ELSE r.updated END AS updated,
        n.rev AS note_rev,
        COALESCE(np.rev, 0) AS properties_rev
    FROM database_rows r
    LEFT JOIN notes n
      ON n.id = r.note_id AND n.workspace_id = r.workspace_id AND NOT n.deleted
    LEFT JOIN note_properties np
      ON np.workspace_id = r.workspace_id AND np.note_id = r.note_id
    WHERE r.database_id = %s AND r.workspace_id = %s
      AND (r.note_id IS NULL OR (n.id IS NOT NULL AND r.note_id = ANY(%s::uuid[])))
), effective_rows AS (
    SELECT b.*,
           (ROW_NUMBER() OVER (ORDER BY b.position ASC, b.created ASC, b.id ASC) - 1)::int AS visible_position
    FROM effective_base b
)
"""


def _catalog_defs(c, wid) -> dict:
    rows = c.execute(
        'SELECT id, name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s',
        (wid,),
    ).fetchall()
    return {r['id']: r for r in rows}


def _canonical_properties(c, wid, props, catalog=None) -> list[dict]:
    """Return DB presentation order/labels with canonical workspace type and options."""
    catalog = catalog if catalog is not None else _catalog_defs(c, wid)
    out = []
    for raw in props or []:
        if not isinstance(raw, dict) or not isinstance(raw.get('id'), str):
            continue
        prop = json.loads(json.dumps(raw))
        definition = catalog.get(prop['id'])
        if definition and definition.get('type') in PROP_TYPES:
            prop['type'] = definition['type']
            if definition['type'] in ('select', 'multi_select'):
                prop['options'] = list(definition.get('options') or [])
            else:
                prop.pop('options', None)
            if not isinstance(prop.get('name'), str) or not prop['name']:
                prop['name'] = definition.get('name') or prop['id']
        out.append(prop)
    return out


def _property_definition_compat(c, wid, props, previous_props=None, database_id=None, *, lock=False):
    """Check catalog compatibility and compute the merged option list without writing."""
    suffix = ' FOR UPDATE' if lock else ''
    merged_changes = {}
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        if not isinstance(pid, str) or not PROP_ID_RE.fullmatch(pid) or ptype not in PROP_TYPES:
            continue
        existing = c.execute(
            'SELECT name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s' + suffix,
            (wid, pid),
        ).fetchone()
        if not existing:
            continue
        if existing['type'] != ptype:
            raise HTTPException(409, 'property_id_in_use')
        current_opts = [o for o in (existing['options'] if isinstance(existing['options'], list) else []) if isinstance(o, dict) and isinstance(o.get('value'), str)]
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


def _validate_catalog_option_order_color(c, wid, props, *, lock=False):
    """Reject DB schema requests that try to reorder or recolor existing global options.

    Option order and colors are versioned catalog data changed only through
    PUT /api/properties/{prop_id} (with expected_rev). DB schema updates may add
    new options and select/remap values, but must not silently appear to change
    existing catalog option order or color.
    """
    suffix = ' FOR UPDATE' if lock else ''
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        if not isinstance(pid, str) or not PROP_ID_RE.fullmatch(pid) or ptype not in ('select', 'multi_select'):
            continue
        existing = c.execute(
            'SELECT type, options FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s' + suffix,
            (wid, pid),
        ).fetchone()
        if not existing:
            continue
        if existing['type'] != ptype:
            raise HTTPException(409, 'property_id_in_use')
        current_opts = [o for o in (existing['options'] if isinstance(existing['options'], list) else []) if isinstance(o, dict) and isinstance(o.get('value'), str)]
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


def _definition_exists(c, wid, pid) -> bool:
    return c.execute(
        'SELECT 1 FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s',
        (wid, pid),
    ).fetchone() is not None


def _assert_fresh_property_allowed(c, wid, pid, database_id=None):
    """Reject first registration of a property id that collides with undeclared legacy values.

    Re-adding an existing workspace_property_definitions entry to a database is
    always allowed; a brand-new definition must not expose an orphan key already
    sitting in linked note properties or unlinked row values anywhere in the
    workspace, not only in the database being edited.
    """
    if _definition_exists(c, wid, pid):
        return
    if c.execute(
        'SELECT 1 FROM note_properties WHERE workspace_id=%s AND properties ? %s LIMIT 1',
        (wid, pid),
    ).fetchone():
        raise HTTPException(409, 'property_id_in_use')
    row = c.execute(
        'SELECT 1 FROM database_rows WHERE workspace_id=%s AND note_id IS NULL '
        'AND values ? %s LIMIT 1',
        (wid, pid),
    ).fetchone()
    if row:
        raise HTTPException(409, 'property_id_in_use')


def _sync_property_definitions(c, wid, props, previous_props=None, database_id=None):
    """Register/merge validated database property definitions into the workspace catalog.

    Existing catalog values, option order and colors always win; DB schema edits
    only append newly declared select/multi_select options. Removing a global
    catalog option is an explicit owner-gated mutation through
    PUT /api/properties/{prop_id}. Every effective catalog change increments the
    definition revision and invalidates peer database revisions.
    """
    changed_pids = set()
    for prop in props or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get('id')
        ptype = prop.get('type')
        pname = prop.get('name') or pid
        raw_opts = prop.get('options') if isinstance(prop.get('options'), list) else []
        if not isinstance(pid, str) or not PROP_ID_RE.fullmatch(pid) or ptype not in PROP_TYPES:
            continue
        existing = c.execute(
            'SELECT name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, pid),
        ).fetchone()
        if not existing:
            _assert_fresh_property_allowed(c, wid, pid, database_id)
            inserted = c.execute(
                """INSERT INTO workspace_property_definitions(workspace_id, id, name, type, options, rev)
                   VALUES(%s, %s, %s, %s, %s::jsonb, 1)
                   ON CONFLICT (workspace_id, id) DO NOTHING
                   RETURNING id, name, type, options, rev""",
                (wid, pid, pname, ptype, json.dumps(raw_opts if ptype in ('select', 'multi_select') else [], ensure_ascii=False)),
            ).fetchone()
            if inserted:
                continue
            existing = c.execute(
                'SELECT name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s FOR UPDATE',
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
        if added or not _json_equal(ordered, existing['options']):
            c.execute(
                'UPDATE workspace_property_definitions SET options=%s::jsonb, rev=rev+1, updated=now() '
                'WHERE workspace_id=%s AND id=%s',
                (json.dumps(ordered, ensure_ascii=False), wid, pid),
            )
            changed_pids.add(pid)
    for pid in changed_pids:
        c.execute(
            """UPDATE workspace_databases d SET rev=rev+1, updated=now()
               WHERE d.workspace_id=%s AND (%s::uuid IS NULL OR d.id<>%s::uuid)
                 AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.properties) p WHERE p->>'id'=%s)""",
            (wid, database_id, database_id, pid),
        )


def _format_property_def(row) -> dict:
    out = {
        'id': row['id'],
        'name': row['name'],
        'type': row['type'],
        'rev': int(row['rev']) if row.get('rev') is not None else 1,
    }
    if row['type'] in ('select', 'multi_select'):
        out['options'] = row['options'] if isinstance(row['options'], list) else []
    return out


def _upsert_note_properties(c, wid, note_id, changes):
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
                if k not in props or not _json_equal(props[k], v):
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


def _bump_linked_db_content_revs_many(c, wid, note_ids, exclude_db_id=None):
    ids = sorted({str(n) for n in note_ids if n})
    if not ids:
        return
    if exclude_db_id is not None:
        c.execute(
            """UPDATE workspace_databases d SET content_rev=d.content_rev+1, updated=now()
               WHERE d.workspace_id=%s AND d.id<>%s
                 AND EXISTS (SELECT 1 FROM database_rows r
                             WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id AND r.note_id=ANY(%s::uuid[]))""",
            (wid, exclude_db_id, ids),
        )
    else:
        c.execute(
            """UPDATE workspace_databases d SET content_rev=d.content_rev+1, updated=now()
               WHERE d.workspace_id=%s
                 AND EXISTS (SELECT 1 FROM database_rows r
                             WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id AND r.note_id=ANY(%s::uuid[]))""",
            (wid, ids),
        )


def _bump_linked_db_content_revs(c, wid, note_id, exclude_db_id=None):
    _bump_linked_db_content_revs_many(c, wid, [note_id], exclude_db_id=exclude_db_id)


def _load_effective_row(c, wid, did, rid, readable):
    readable_list = sorted(readable)
    return c.execute(
        _EFFECTIVE_ROWS_CTE + ' SELECT * FROM effective_rows WHERE id=%s',
        (did, wid, readable_list, rid),
    ).fetchone()


def _note_chain_restricted(c, wid, nid):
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


def _effective_snapshot(eff, note_body=None):
    return (
        str(eff['id']), int(eff['rev']),
        str(eff['note_id']) if eff.get('note_id') else None,
        eff['title'], eff['icon'] or '', eff['cover'] or '',
        _canonical_json(eff['values'] if isinstance(eff['values'], dict) else {}),
        int(eff['visible_position']) if eff.get('visible_position') is not None else int(eff['position']),
        int(eff['note_rev']) if eff.get('note_rev') is not None else None,
        int(eff['properties_rev']) if eff.get('properties_rev') is not None else 0,
        _iso_stamp(eff['updated']), note_body,
    )


def _apply_note_metadata(c, wid, note_id, icon, cover):
    norm_icon = _normalize_note_icon(icon) if icon is not None else ''
    norm_cover = _normalize_note_cover(cover) if cover is not None else ''
    c.execute(
        'UPDATE notes SET icon=%s, cover=%s WHERE id=%s AND workspace_id=%s',
        (norm_icon, norm_cover, note_id, wid),
    )
    return norm_icon, norm_cover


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
    allowed_note_ids=None,
    collect_sources=False,
):
    did = str(drow['id'])
    wid = str(drow['workspace_id'])
    props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
    prop_map = {p['id']: p for p in props if isinstance(p, dict) and isinstance(p.get('id'), str)}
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

    readable = _readable_note_ids(scope, c)
    if allowed_note_ids is not None:
        readable &= {str(x) for x in allowed_note_ids}
    readable_list = sorted(readable)
    cte_params = [did, wid, readable_list]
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
        _EFFECTIVE_ROWS_CTE + 'SELECT count(*) AS n FROM effective_rows r',
        cte_params,
    ).fetchone()
    row_count = int(total_row['n'])
    source_note_ids = []
    if collect_sources:
        source_rows = c.execute(
            _EFFECTIVE_ROWS_CTE + 'SELECT DISTINCT r.note_id FROM effective_rows r '
            'WHERE r.note_id IS NOT NULL ORDER BY r.note_id',
            cte_params,
        ).fetchall()
        source_note_ids = [str(r['note_id']) for r in source_rows]

    group_totals = []
    if gb_pid:
        gexpr, gparams = _group_expr(gb_pid, prop_map)
        base_sql = ' AND '.join(base_where)
        grouped = c.execute(
            _EFFECTIVE_ROWS_CTE + f"SELECT {gexpr} AS key, count(*) AS n FROM effective_rows r WHERE {base_sql} "
            'GROUP BY 1 ORDER BY 1 NULLS LAST',
            cte_params + gparams + base_params,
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
        _EFFECTIVE_ROWS_CTE + f'SELECT count(*) AS n FROM effective_rows r WHERE {final_sql}',
        cte_params + final_params,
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
        _EFFECTIVE_ROWS_CTE + f'SELECT r.* FROM effective_rows r WHERE {final_sql} '
        f'ORDER BY {", ".join(order_parts)} LIMIT %s OFFSET %s',
        cte_params + final_params + order_params + [limit + 1, offset],
    ).fetchall()
    has_more = len(rows) > limit or offset + min(len(rows), limit) < matched_count
    page_rows = rows[:limit]
    result = {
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
    if collect_sources:
        result['source_note_ids'] = source_note_ids
    return result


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


def _validate_option_remaps(raw, old_props, new_props):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError('option_remaps must be an object')
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    out = {}
    for pid, mapping in raw.items():
        if not isinstance(pid, str) or pid not in new_map or pid not in old_map:
            raise ValueError('Unknown option remap property')
        old_prop = old_map[pid]
        new_prop = new_map[pid]
        if old_prop['type'] != new_prop['type'] or new_prop['type'] not in ('select', 'multi_select'):
            raise ValueError('Option remap requires a select property')
        if not isinstance(mapping, dict):
            raise ValueError('Invalid option remap')
        old_opts = _option_set(old_prop)
        clean = {}
        for old_val, new_val in mapping.items():
            if not isinstance(old_val, str) or not 1 <= len(old_val) <= 60:
                raise ValueError('Invalid option remap source')
            try:
                old_val.encode('utf-8')
            except UnicodeEncodeError:
                raise ValueError('Invalid option remap source') from None
            if old_val != old_val.strip() or '\x00' in old_val:
                raise ValueError('Invalid option remap source')
            _reject_label_chars(old_val)
            if old_opts and old_val not in old_opts:
                raise ValueError('Invalid option remap source')
            if new_val is None:
                clean[old_val] = None
                continue
            if not isinstance(new_val, str) or new_val != new_val.strip() or '\x00' in new_val:
                raise ValueError('Invalid option remap target')
            try:
                new_val.encode('utf-8')
            except UnicodeEncodeError:
                raise ValueError('Invalid option remap target') from None
            validated = validate_cell_value(
                {'id': pid, 'type': 'select', 'options': new_prop.get('options') or []},
                new_val,
            )
            clean[old_val] = validated
        if clean:
            out[pid] = clean
    return out


def _option_rewrite_condition(expr_prefix, pid, mapping, new_prop):
    """SQL condition for values that need mapping or are incompatible with the new definition."""
    new_vals = sorted(_option_set(new_prop))
    mapping_keys = sorted(mapping.keys())
    clauses = []
    params = []
    if new_prop['type'] == 'select':
        inner = []
        if mapping_keys:
            inner.append(f"({expr_prefix}->>%s) = ANY(%s::text[])")
            params.extend([pid, mapping_keys])
        if new_vals:
            inner.append(f"NOT (({expr_prefix}->>%s) = ANY(%s::text[]))")
            params.extend([pid, new_vals])
        if not inner:
            return None, []
        clauses.append(f"(jsonb_typeof({expr_prefix}->%s)='string' AND (" + ' OR '.join(inner) + '))')
        params.insert(0, pid)
    else:
        conds = []
        if mapping_keys:
            conds.append("e = ANY(%s::text[])")
            params.append(mapping_keys)
        if new_vals:
            conds.append("NOT (e = ANY(%s::text[]))")
            params.append(new_vals)
        if not conds:
            return None, []
        clauses.append(
            f"(jsonb_typeof({expr_prefix}->%s)='array' AND EXISTS ("
            f"SELECT 1 FROM jsonb_array_elements_text({expr_prefix}->%s) e WHERE " + ' OR '.join(conds) + '))'
        )
        params = [pid, pid] + params
    return '(' + ' OR '.join(clauses) + ')', params


def _option_value_valid(prop, value):
    if value is None:
        return True
    options = _option_set(prop)
    try:
        validate_cell_value(prop, value)
    except ValueError:
        return False
    if prop['type'] == 'select':
        return isinstance(value, str) and (not options or value in options)
    if prop['type'] == 'multi_select':
        return isinstance(value, list) and all(isinstance(v, str) and (not options or v in options) for v in value)
    return True


def _prepare_schema_transition(c, did, wid, old_props, new_props, option_remaps, *, lock, writable_note_ids=None):
    old_map = {p['id']: p for p in old_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
    option_maps = _validate_option_remaps(option_remaps, old_props, new_props)
    writable = {str(x) for x in (writable_note_ids or set())}

    # First registration of a property id must not expose undeclared legacy/orphan
    # keys. Re-adding an existing global catalog definition to this database stays allowed.
    for pid in new_map:
        if pid not in old_map:
            _assert_fresh_property_allowed(c, wid, pid, database_id=did)

    removed_ids = [pid for pid in old_map if pid not in new_map]
    for pid, old_prop in old_map.items():
        if pid not in new_map:
            continue
        new_prop = new_map[pid]
        if old_prop.get('type') != new_prop.get('type'):
            unlinked = c.execute(
                'SELECT 1 FROM database_rows r WHERE r.database_id=%s AND r.workspace_id=%s '
                'AND r.note_id IS NULL AND r.values ? %s LIMIT 1',
                (did, wid, pid),
            ).fetchone()
            linked = c.execute(
                '''SELECT 1 FROM database_rows r
                   JOIN note_properties np ON np.workspace_id=r.workspace_id AND np.note_id=r.note_id
                   WHERE r.database_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                     AND np.properties ? %s LIMIT 1''',
                (did, wid, pid),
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
        if _option_set(old_prop) == _option_set(new_prop) and not mapping:
            continue
        effective_maps[pid] = mapping

    if effective_maps:
        # Field remap eligibility for linked notes depends only on write access,
        # never on the stored (possibly restricted) option values. Check before
        # any value probe or 501-candidate count so hidden values cannot influence
        # the response and remain untouched.
        restricted_linked = c.execute(
            '''SELECT 1 FROM database_rows r
               WHERE r.database_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                 AND NOT (r.note_id = ANY(%s::uuid[]))
               LIMIT 1''',
            (did, wid, sorted(writable)),
        ).fetchone()
        if restricted_linked:
            raise HTTPException(409, 'option_remap_required')

    unlinked_rewrites = []
    linked_rewrites = []
    # Unlinked rows carry their own physical values (removed keys are dropped here only).
    unlinked_parts = []
    unlinked_params = []
    if removed_ids:
        unlinked_parts.append('(values ?| %s::text[])')
        unlinked_params.append(removed_ids)
    for pid, mapping in effective_maps.items():
        cond, cond_params = _option_rewrite_condition('values', pid, mapping, new_map[pid])
        if cond:
            unlinked_parts.append(cond)
            unlinked_params.extend(cond_params)
    if unlinked_parts:
        suffix = ' FOR UPDATE' if lock else ''
        candidates = c.execute(
            f'SELECT id, rev, values FROM database_rows '
            f'WHERE database_id=%s AND workspace_id=%s AND note_id IS NULL AND ('
            + ' OR '.join(unlinked_parts) + f') ORDER BY id LIMIT 501{suffix}',
            [did, wid] + unlinked_params,
        ).fetchall()
        if len(candidates) > MAX_REWRITE_ROWS:
            raise HTTPException(409, 'schema_rewrite_too_large')
        for row in candidates:
            values = row['values'] if isinstance(row['values'], dict) else {}
            rewritten = _rewrite_row_values(values, removed_ids, effective_maps, new_map)
            for pid, new_prop in ((p, new_map[p]) for p in effective_maps):
                if not _option_value_valid(new_prop, rewritten.get(pid)):
                    raise HTTPException(409, 'option_remap_required')
            if not _json_equal(rewritten, values):
                unlinked_rewrites.append({
                    'id': str(row['id']),
                    'rev': int(row['rev']),
                    'values': rewritten,
                })

    # Linked rows store canonical global properties in note_properties; removing a
    # DB column never deletes the global key. Only option remaps rewrite linked notes.
    if effective_maps:
        linked_parts = []
        linked_params = []
        for pid, mapping in effective_maps.items():
            cond, cond_params = _option_rewrite_condition('np.properties', pid, mapping, new_map[pid])
            if cond:
                linked_parts.append(cond)
                linked_params.extend(cond_params)
        if linked_parts:
            linked_note_rows = c.execute(
                '''SELECT DISTINCT r.note_id
                   FROM database_rows r
                   JOIN note_properties np
                     ON np.workspace_id=r.workspace_id AND np.note_id=r.note_id
                   WHERE r.database_id=%s AND r.workspace_id=%s AND r.note_id IS NOT NULL
                     AND (''' + ' OR '.join(linked_parts) + ''')
                   ORDER BY r.note_id LIMIT 501''',
                [did, wid] + linked_params,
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
                    rewritten = _rewrite_row_values(props, [], effective_maps, new_map)
                    for pid, new_prop in ((p, new_map[p]) for p in effective_maps):
                        if not _option_value_valid(new_prop, rewritten.get(pid)):
                            raise HTTPException(409, 'option_remap_required')
                    if not _json_equal(rewritten, props):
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
    option_maps = _validate_option_remaps(option_remaps, old_props, new_props)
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


def _plan_database_update(c, did, wid, cur, body, lang, *, lock, writable_note_ids=None):
    old_props = _canonical_properties(c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
    next_name = _db_name(body['name']) if 'name' in body else cur['name']
    next_icon = _strict_icon(body['icon'], 'icon') if 'icon' in body else cur['icon']
    next_desc = _db_description(body['description']) if 'description' in body else cur['description']
    if 'default_view' in body and body.get('default_view') not in VIEW_TYPES:
        raise ValueError('Invalid default_view')
    if 'properties' in body:
        next_props = validate_properties(body['properties'])
        # Catalog immutability and option catalog policy are checked before any
        # value-dependent probes so errors never depend on restricted row values.
        _validate_catalog_option_order_color(c, wid, next_props, lock=lock)
        _property_definition_compat(c, wid, next_props, lock=lock)
        transition = _prepare_schema_transition(
            c, did, wid, old_props, next_props, body.get('option_remaps'), lock=lock,
            writable_note_ids=writable_note_ids,
        )
    else:
        if 'option_remaps' in body:
            raise ValueError('option_remaps requires properties')
        next_props = old_props
        transition = {'removed_ids': [], 'option_maps': {}, 'rewrite_rows': [], 'rewrite_notes': []}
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
        'rewrite_notes': transition.get('rewrite_notes', []),
        'option_maps': transition['option_maps'],
        'old_properties': old_props,
        'requires_content_rev': bool(transition['rewrite_rows'] or transition.get('rewrite_notes')),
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
        out = []
        has_more = False
        with db() as c:
            if not c.execute(
                'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (wid, row['scope'].principal.user_id),
            ).fetchone():
                if response is not None:
                    response.headers['X-Databases-Has-More'] = 'false'
                return []
            readable_list = sorted(_readable_note_ids(row['scope'], c))
            catalog = _catalog_defs(c, wid)
            rows = c.execute(
                """SELECT d.*, (SELECT count(*) FROM database_rows r
                                LEFT JOIN notes n ON n.id=r.note_id AND n.workspace_id=r.workspace_id AND NOT n.deleted
                                WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id
                                  AND (r.note_id IS NULL OR (n.id IS NOT NULL AND r.note_id=ANY(%s::uuid[])))) AS row_count
                   FROM workspace_databases d
                   WHERE d.workspace_id=%s
                   ORDER BY d.updated DESC, d.name, d.id LIMIT %s OFFSET %s""",
                (readable_list, wid, limit + 1, offset),
            ).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            for r in rows:
                copy = dict(r)
                copy['properties'] = _canonical_properties(c, wid, copy['properties'] if isinstance(copy['properties'], list) else [], catalog)
                out.append(_format_db(copy, copy['row_count'], lang))
        if response is not None:
            response.headers['X-Databases-Has-More'] = 'true' if has_more else 'false'
            if has_more:
                response.headers['X-Databases-Next-Offset'] = str(offset + limit)
        return out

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
        create_pages = body.get('create_pages', True)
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
                _sync_property_definitions(c, wid, properties, database_id=did)
                for idx, item in enumerate(prepared):
                    store.commit_uploaded_note(
                        item['title'], item['body'], pages[idx]['key'],
                        connection=c, new_note_id=item['note_id'],
                        acquire_lock=False, stamp_scope=False, scope=scope,
                    )
                    if item.get('icon') or item.get('cover'):
                        _apply_note_metadata(c, wid, item['note_id'], item['icon'], item['cover'])
                    c.execute(
                        """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                           VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                        (item['row_id'], did, wid, item['note_id'], item['title'],
                         item['icon'], item['cover'], idx),
                    )
                    if item['vals']:
                        _upsert_note_properties(c, wid, item['note_id'], item['vals'])
                if isinstance(rec, dict):
                    rec_copy = dict(rec)
                    rec_copy['properties'] = _canonical_properties(c, wid, rec_copy['properties'])
                    return rec_copy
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
                _sync_property_definitions(c, wid, properties, database_id=did)
                for idx, item in enumerate(prepared):
                    c.execute(
                        """INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                           VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                        (item['row_id'], did, wid, item['title'], item['icon'], item['cover'],
                         json.dumps(item['vals'], ensure_ascii=False), idx),
                    )
                if isinstance(rec, dict):
                    rec = dict(rec)
                    rec['properties'] = _canonical_properties(c, wid, rec['properties'])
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
            catalog = _catalog_defs(c, wid)
            dcopy = dict(drow)
            dcopy['properties'] = _canonical_properties(c, wid, dcopy['properties'] if isinstance(dcopy['properties'], list) else [], catalog)
            props = dcopy['properties']
            readable = _readable_note_ids(row['scope'], c)
            readable_list = sorted(readable)
            count = c.execute(
                _EFFECTIVE_ROWS_CTE + 'SELECT count(*) AS n FROM effective_rows',
                (did, wid, readable_list),
            ).fetchone()['n']
            page = min(max(1, page), max(1, (count + 499) // 500))
            items = c.execute(
                _EFFECTIVE_ROWS_CTE + '''SELECT * FROM effective_rows
                   ORDER BY position, created, id LIMIT 500 OFFSET %s''',
                (did, wid, readable_list, (page - 1) * 500),
            ).fetchall()
            return {
                'database': _format_db(dcopy, count, lang),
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
            scope.can_create(c)
            cur = c.execute(
                'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Database not found')
            canonical_current = _canonical_properties(c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
            if 'expected_properties' in body and not _json_equal(body.get('expected_properties'), canonical_current):
                raise HTTPException(409, 'Properties changed. Reload before editing.')
            if int(cur['rev']) != body['expected_rev']:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before editing.')
            writable = {str(x) for x in scope.ids(c, 'write')}
            pre = _plan_database_update(c, did, wid, cur, body, lang, lock=False, writable_note_ids=writable)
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
            canonical_current = _canonical_properties(c, wid, cur['properties'] if isinstance(cur['properties'], list) else [])
            if 'expected_properties' in body and not _json_equal(body.get('expected_properties'), canonical_current):
                raise HTTPException(409, 'Properties changed. Reload before editing.')
            if int(cur['rev']) != body['expected_rev']:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if 'expected_content_rev' in body and int(cur['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before editing.')
            writable = {str(x) for x in scope.ids(c, 'write')}
            plan = _plan_database_update(c, did, wid, cur, body, lang, lock=True, writable_note_ids=writable)
            if plan['requires_content_rev'] and 'expected_content_rev' not in body:
                raise ValueError('expected_content_rev is required for schema rewrites')
            for item in plan['rewrite_rows']:
                updated = c.execute(
                    """UPDATE database_rows SET values=%s::jsonb, rev=rev+1, updated=now()
                       WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id""",
                    (json.dumps(item['values'], ensure_ascii=False), item['id'], did, wid, item['rev']),
                ).fetchone()
                if not updated:
                    raise HTTPException(409, 'Row changed; reload before editing.')
            affected_notes = []
            for item in plan['rewrite_notes']:
                updated = c.execute(
                    """UPDATE note_properties SET properties=%s::jsonb, rev=rev+1, updated=now()
                       WHERE workspace_id=%s AND note_id=%s AND rev=%s RETURNING note_id""",
                    (json.dumps(item['properties'], ensure_ascii=False), wid, item['note_id'], item['rev']),
                ).fetchone()
                if not updated:
                    raise HTTPException(409, 'Row changed; reload before editing.')
                affected_notes.append(item['note_id'])
            if affected_notes:
                c.execute(
                    """UPDATE database_rows SET rev=rev+1, updated=now()
                       WHERE database_id=%s AND workspace_id=%s AND note_id=ANY(%s::uuid[])""",
                    (did, wid, affected_notes),
                )
                _bump_linked_db_content_revs_many(c, wid, affected_notes, exclude_db_id=did)
            increment = 1 if (plan['rewrite_rows'] or plan['rewrite_notes']) else 0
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
            if 'properties' in body:
                _sync_property_definitions(
                    c, wid, plan['properties'], previous_props=plan['old_properties'], database_id=did,
                )
            if isinstance(rec, dict):
                rec = dict(rec)
                rec['properties'] = _canonical_properties(c, wid, rec['properties'])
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
            dcopy = dict(drow)
            dcopy['properties'] = _canonical_properties(c, wid, dcopy['properties'] if isinstance(dcopy['properties'], list) else [])
            result = run_database_query(
                c, scope, dcopy,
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
            'database': _format_db(dcopy, result['row_count'], lang),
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
        create_page = body.get('create_page', True)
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
                props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
                vals = validate_row_values(values, props)
                pos_row = c.execute(
                    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                    (did, wid),
                ).fetchone()
                rid = str(uuid.uuid4())
                rec = c.execute(
                    '''INSERT INTO database_rows(id,database_id,workspace_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,%s) RETURNING *''',
                    (rid, did, wid, title, icon, cover, json.dumps(vals, ensure_ascii=False), int(pos_row['next_pos'])),
                ).fetchone()
                touched = c.execute(
                    '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                    (did, wid, expected_db_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                readable = _readable_note_ids(scope, c)
                eff = _load_effective_row(c, wid, did, rid, readable)
            return _format_row(eff or rec, props, readable)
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
            props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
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
            props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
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
            norm_icon = _normalize_note_icon(icon)
            norm_cover = _normalize_note_cover(cover)
            if norm_icon or norm_cover:
                _apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
            rec = c.execute(
                '''INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s) RETURNING *''',
                (row_id, did, wid, note_id, title, norm_icon, norm_cover, int(pos_row['next_pos'])),
            ).fetchone()
            _upsert_note_properties(c, wid, note_id, vals)
            touched = c.execute(
                '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            readable = _readable_note_ids(scope, c)
            eff = _load_effective_row(c, wid, did, row_id, readable)
            if not eff:
                raise HTTPException(409, 'Database changed; reload before editing.')
            return eff, props, readable

        rec, props, readable = _commit_linked_pages(scope, pages, apply, 'policy_lock_create_row')
        return _format_row(rec, props, readable)

    @app.put('/api/databases/{db_id}/rows/{row_id}')
    def update_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict):
            raise ValueError('Invalid row update payload')
        allowed = {
            'title', 'icon', 'cover', 'values', 'expected_rev', 'expected_db_rev',
            'before_row_id', 'expected_content_rev', 'expected_note_rev', 'expected_properties_rev',
            'expected_icon', 'expected_cover',
        }
        if set(body.keys()) - allowed:
            raise ValueError('Unknown row field')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        if 'expected_content_rev' in body:
            _strict_rev(body.get('expected_content_rev'), 'expected_content_rev')
        if 'expected_note_rev' in body:
            _strict_rev(body.get('expected_note_rev'), 'expected_note_rev')
        if 'expected_properties_rev' in body:
            _property_rev(body.get('expected_properties_rev'), 'expected_properties_rev')
        expected_icon_raw = _strict_icon(body.get('expected_icon'), 'expected_icon') if 'expected_icon' in body else None
        expected_cover_raw = _strict_cover(body.get('expected_cover')) if 'expected_cover' in body else None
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
        uploads = []
        commit_attempted = False

        def analyze(c, *, lock):
            drow_sql = 'SELECT * FROM workspace_databases WHERE id=%s AND workspace_id=%s'
            if lock:
                drow_sql += ' FOR UPDATE'
            drow = c.execute(drow_sql, (did, wid)).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            if int(drow['rev']) != expected_db_rev:
                raise HTTPException(409, 'Database changed; reload before editing.')
            if 'expected_content_rev' in body and int(drow['content_rev']) != body['expected_content_rev']:
                raise HTTPException(409, 'Database content changed; reload before editing.')
            readable = _readable_note_ids(scope, c)
            eff = _load_effective_row(c, wid, did, rid, readable)
            if not eff:
                raise HTTPException(404, 'Row not found')
            if int(eff['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            base = None
            lnote = None
            linked_nid = str(eff['note_id']) if eff['note_id'] else None
            editing = any(k in body for k in ('title', 'icon', 'cover', 'values'))
            if lock:
                base = c.execute(
                    'SELECT * FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s FOR UPDATE',
                    (rid, did, wid),
                ).fetchone()
                if not base:
                    raise HTTPException(404, 'Row not found')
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
                    eff = _load_effective_row(c, wid, did, rid, readable)
                    if not eff:
                        raise HTTPException(404, 'Row not found')
            props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            if linked_nid and editing:
                scope.require(linked_nid, 'write', c)
            if linked_nid and lnote is None:
                lnote = c.execute(
                    'SELECT id, title, body, icon, cover, rev FROM notes '
                    'WHERE id=%s AND workspace_id=%s AND NOT deleted',
                    (linked_nid, wid),
                ).fetchone()
            if linked_nid and not lnote:
                raise HTTPException(404, 'Row not found')
            if linked_nid and 'expected_note_rev' in body:
                if int(eff['note_rev']) != body['expected_note_rev']:
                    raise HTTPException(409, 'Row changed; reload before editing.')
            if linked_nid and 'expected_properties_rev' in body:
                if int(eff['properties_rev']) != body['expected_properties_rev']:
                    raise HTTPException(409, 'Row changed; reload before editing.')
            if 'expected_icon' in body:
                current_icon = _normalize_note_icon(expected_icon_raw) if linked_nid else expected_icon_raw
                if current_icon != (eff['icon'] or ''):
                    raise HTTPException(409, 'Row changed; reload before editing.')
            if 'expected_cover' in body:
                current_cover = _normalize_note_cover(expected_cover_raw)
                if current_cover != (eff['cover'] or ''):
                    raise HTTPException(409, 'Row changed; reload before editing.')
            next_pos = int(eff['position'])
            other_updates = []
            if is_move:
                visible = c.execute(
                    _EFFECTIVE_ROWS_CTE + ' SELECT id, rev, position, visible_position FROM effective_rows ORDER BY position, created, id',
                    (did, wid, sorted(readable)),
                ).fetchall()
                visible_ids = [str(r['id']) for r in visible]
                if before_row_id is not None and before_row_id not in visible_ids:
                    raise HTTPException(404, 'Row not found')
                if lock:
                    c.execute(
                        'SELECT id FROM database_rows WHERE database_id=%s AND workspace_id=%s '
                        'ORDER BY position, created, id FOR UPDATE',
                        (did, wid),
                    ).fetchall()
                slots = [int(r['position']) for r in visible]
                new_order = [x for x in visible_ids if x != rid]
                if before_row_id is None:
                    new_order.append(rid)
                else:
                    new_order.insert(new_order.index(before_row_id), rid)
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
                next_icon = _normalize_note_icon(body['icon']) if 'icon' in body else (lnote['icon'] or '')
                next_cover = _normalize_note_cover(body['cover']) if 'cover' in body else (lnote['cover'] or '')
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
                        raise ValueError('expected_icon/expected_cover or expected_note_rev with expected_content_rev is required for linked metadata updates')
                existing_values = eff['values'] if isinstance(eff['values'], dict) else {}
                if 'values' in body:
                    changes = _validate_row_patch(body['values'], props, existing_values=existing_values)
                next_values = existing_values
            else:
                next_title = _row_title(body['title'], current=eff['title']) if 'title' in body else eff['title']
                next_icon = _strict_icon(body['icon']) if 'icon' in body else (eff['icon'] or '')
                next_cover = _strict_cover(body['cover']) if 'cover' in body else (eff['cover'] or '')
                next_values = dict(eff['values']) if isinstance(eff['values'], dict) else {}
                if 'values' in body:
                    changes = _validate_row_patch(body['values'], props, existing_values=next_values)
                    for k, v in changes.items():
                        if v is None:
                            next_values.pop(k, None)
                        else:
                            next_values[k] = v
                stored_values = next_values
            note_body = lnote['body'] if lnote else None
            snapshot = _effective_snapshot(eff, note_body)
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

        try:
            with db() as c:
                scope.authenticate(c)
                scope.can_create(c)
                pre = analyze(c, lock=False)
            if pre['upload_info'] is not None:
                info = pre['upload_info']
                _client, key = store.upload_note_object(
                    info['note_id'], info['rev'], info['body'], ledger=uploads,
                )
            result = None
            with db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                c.execute("SELECT set_config('graphstead.skip_note_db_bump','on',true)")
                scope.authenticate(c)
                scope.can_create(c)
                cur = analyze(c, lock=True)
                if cur['snapshot'] != pre['snapshot'] or cur['upload_info'] != pre['upload_info']:
                    raise HTTPException(409, 'Row changed; reload before editing.')
                if cur['upload_info'] is not None and not uploads:
                    raise HTTPException(503, 'Update unavailable')
                readable = cur['readable']
                linked_nid = cur['linked_nid']
                lnote = cur['lnote']
                next_title = cur['next_title']
                next_icon = cur['next_icon']
                next_cover = cur['next_cover']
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
                            raise HTTPException(409, 'Row changed; reload before editing.') from None
                        except LookupError:
                            raise HTTPException(404, 'Row not found') from None
                        except ValueError:
                            raise HTTPException(422, 'Use a title of 1–180 characters without paths or brackets') from None
                    if cur['icon_changed'] or cur['cover_changed']:
                        c.execute(
                            'UPDATE notes SET icon=%s, cover=%s WHERE id=%s AND workspace_id=%s',
                            (next_icon, next_cover, linked_nid, wid),
                        )
                    props_changed = False
                    if cur['changes'] is not None:
                        _p, _r, props_changed = _upsert_note_properties(c, wid, linked_nid, cur['changes'])
                    if cur['title_changed'] or cur['icon_changed'] or cur['cover_changed'] or props_changed:
                        _bump_linked_db_content_revs(c, wid, linked_nid, exclude_db_id=did)
                    row_values = cur['base_values']
                    effectful = bool(
                        cur['title_changed'] or cur['icon_changed'] or cur['cover_changed']
                        or props_changed or is_move
                    )
                else:
                    row_values = cur['stored_values'] if cur['stored_values'] is not None else {}
                    effectful = True
                if linked_nid and not effectful:
                    # Unchanged linked metadata still requires preconditions, but
                    # must not churn row or database revisions.
                    eff = cur['eff']
                    scope.stamp(c)
                    result = (eff, cur['props'], readable)
                else:
                    rec = c.execute(
                        '''UPDATE database_rows
                           SET title=%s, icon=%s, cover=%s, values=%s::jsonb, position=%s,
                               rev=rev+1, updated=now()
                           WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING *''',
                        (next_title, next_icon, next_cover, json.dumps(row_values, ensure_ascii=False),
                         cur['next_pos'], rid, did, wid, expected_rev),
                    ).fetchone()
                    if not rec:
                        raise HTTPException(409, 'Row changed; reload before editing.')
                    for new_pos, other_id, other_rev in cur['other_updates']:
                        updated = c.execute(
                            '''UPDATE database_rows SET position=%s, rev=rev+1, updated=now()
                               WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                            (new_pos, other_id, did, wid, other_rev),
                        ).fetchone()
                        if not updated:
                            raise HTTPException(409, 'Row changed; reload before editing.')
                    touched = c.execute(
                        '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                           WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                        (did, wid, expected_db_rev),
                    ).fetchone()
                    if not touched:
                        raise HTTPException(409, 'Database changed; reload before editing.')
                    eff = _load_effective_row(c, wid, did, rid, readable)
                    if not eff:
                        raise HTTPException(409, 'Row changed; reload before editing.')
                    scope.stamp(c)
                    if uploads:
                        commit_attempted = True
                    result = (eff, cur['props'], readable)
            eff, props, readable = result
            return _format_row(eff, props, readable)
        except BaseException:
            if commit_attempted and uploads:
                store.log_ambiguous_commit('policy_lock_update_row')
            elif uploads:
                store.cleanup_note_objects(uploads)
            raise

    @app.post('/api/databases/{db_id}/rows/{row_id}/duplicate')
    def duplicate_row(db_id: str, row_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        rid = identifier(row_id)
        if not isinstance(body, dict) or set(body.keys()) - {'expected_rev', 'expected_db_rev', 'create_page'}:
            raise ValueError('Invalid duplicate payload')
        expected_rev = _require_rev(body, 'expected_rev')
        expected_db_rev = _require_rev(body, 'expected_db_rev')
        create_page = body.get('create_page', True)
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
                readable = _readable_note_ids(scope, c)
                eff = _load_effective_row(c, wid, did, rid, readable)
                if not eff:
                    raise HTTPException(404, 'Row not found')
                if int(eff['rev']) != expected_rev:
                    raise HTTPException(409, 'Row changed; reload before editing.')
                linked_nid = str(eff['note_id']) if eff['note_id'] else None
                if linked_nid and _note_chain_restricted(c, wid, linked_nid):
                    raise HTTPException(409, 'restricted_source')
                props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
                source_values = _visible_values(eff['values'] if isinstance(eff['values'], dict) else {}, props)
                pos_row = c.execute(
                    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                    (did, wid),
                ).fetchone()
                new_id = str(uuid.uuid4())
                rec = c.execute(
                    '''INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,NULL,%s,%s,%s,%s::jsonb,%s) RETURNING *''',
                    (new_id, did, wid, eff['title'], eff['icon'], eff['cover'],
                     json.dumps(source_values, ensure_ascii=False), int(pos_row['next_pos'])),
                ).fetchone()
                touched = c.execute(
                    '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                    (did, wid, expected_db_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                eff_new = _load_effective_row(c, wid, did, new_id, readable)
            return _format_row(eff_new or rec, props, readable)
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
            readable = _readable_note_ids(scope, c)
            eff = _load_effective_row(c, wid, did, rid, readable)
            if not eff:
                raise HTTPException(404, 'Row not found')
            if int(eff['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            linked_nid = str(eff['note_id']) if eff['note_id'] else None
            source_note = None
            if linked_nid:
                if _note_chain_restricted(c, wid, linked_nid):
                    raise HTTPException(409, 'restricted_source')
                source_note = c.execute(
                    'SELECT id, title, body, icon, cover, rev FROM notes '
                    'WHERE id=%s AND workspace_id=%s AND NOT deleted',
                    (linked_nid, wid),
                ).fetchone()
            props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            source_values = _visible_values(eff['values'] if isinstance(eff['values'], dict) else {}, props)
            title = title_ok(eff['title'])
            summary_body = _summary_body(drow['name'], source_values, props)
            icon = eff['icon'] or ''
            cover = eff['cover'] or ''
            snapshot = _effective_snapshot(eff, source_note['body'] if source_note else None)
            previsible = _canonical_json(source_values)
            preprops = _canonical_json(props)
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
            readable2 = _readable_note_ids(scope, c)
            eff2 = _load_effective_row(c, wid, did, rid, readable2)
            if not eff2:
                raise HTTPException(404, 'Row not found')
            if int(eff2['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            linked2 = str(eff2['note_id']) if eff2['note_id'] else None
            source_note2 = None
            if linked2:
                if _note_chain_restricted(c, wid, linked2):
                    raise HTTPException(409, 'restricted_source')
                source_note2 = c.execute(
                    'SELECT id, title, body, icon, cover, rev FROM notes '
                    'WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                    (linked2, wid),
                ).fetchone()
            if _effective_snapshot(eff2, source_note2['body'] if source_note2 else None) != snapshot:
                raise HTTPException(409, 'Row changed; reload before editing.')
            props2 = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            if _canonical_json(props2) != preprops:
                raise HTTPException(409, 'Database changed; reload before editing.')
            values2 = _visible_values(eff2['values'] if isinstance(eff2['values'], dict) else {}, props2)
            if _canonical_json(values2) != previsible:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if _summary_body(drow['name'], values2, props2) != summary_body:
                raise HTTPException(409, 'Database changed; reload before editing.')
            title2 = title_ok(eff2['title'])
            if title2 != title:
                raise HTTPException(409, 'Row changed; reload before editing.')
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            store.commit_uploaded_note(
                title, summary_body, pages[0]['key'],
                connection=c, new_note_id=note_id, acquire_lock=False,
                stamp_scope=False, scope=scope,
            )
            norm_icon = _normalize_note_icon(icon)
            norm_cover = _normalize_note_cover(cover)
            if norm_icon or norm_cover:
                _apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
            rec = c.execute(
                '''INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s) RETURNING *''',
                (new_id, did, wid, note_id, title2, norm_icon, norm_cover, int(pos_row['next_pos'])),
            ).fetchone()
            if values2:
                _upsert_note_properties(c, wid, note_id, values2)
            touched = c.execute(
                '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            readable2 = _readable_note_ids(scope, c)
            eff_new = _load_effective_row(c, wid, did, new_id, readable2)
            if not eff_new:
                raise HTTPException(409, 'Row changed; reload before editing.')
            return eff_new, props2, readable2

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
            readable = _readable_note_ids(scope, c)
            eff = _load_effective_row(c, wid, did, rid, readable)
            if not eff:
                raise HTTPException(404, 'Row not found')
            if int(eff['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            deleted = c.execute(
                'DELETE FROM database_rows WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING id',
                (rid, did, wid, expected_rev),
            ).fetchone()
            if not deleted:
                raise HTTPException(409, 'Row changed; reload before editing.')
            touched = c.execute(
                '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING id''',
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
            drow = c.execute(
                'SELECT rev FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone()
            if not drow:
                raise HTTPException(404, 'Database not found')
            readable = _readable_note_ids(scope, c)
            eff = _load_effective_row(c, wid, did, rid, readable)
            if not eff:
                raise HTTPException(404, 'Row not found')
            if int(drow['rev']) != expected_db_rev or int(eff['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if eff['note_id']:
                return {'note_id': str(eff['note_id'])}
            scope.can_create(c)
            cur = c.execute(
                '''SELECT d.name AS db_name, d.properties AS db_props
                   FROM workspace_databases d WHERE d.id=%s AND d.workspace_id=%s''',
                (did, wid),
            ).fetchone()
            title = title_ok(eff['title'])
            props = _canonical_properties(c, wid, cur['db_props'] if isinstance(cur['db_props'], list) else [])
            visible_vals = _visible_values(eff['values'] if isinstance(eff['values'], dict) else {}, props)
            summary_body = _summary_body(cur['db_name'], visible_vals, props)
            icon = eff['icon'] or ''
            cover = eff['cover'] or ''
            snapshot = _effective_snapshot(eff)
            previsible = _canonical_json(visible_vals)
            preprops = _canonical_json(props)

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
            readable2 = _readable_note_ids(scope, c)
            eff2 = _load_effective_row(c, wid, did, rid, readable2)
            if not eff2:
                raise HTTPException(404, 'Row not found')
            if int(eff2['rev']) != expected_rev:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if eff2['note_id']:
                raise HTTPException(409, 'Row already has a linked page')
            if _effective_snapshot(eff2) != snapshot:
                raise HTTPException(409, 'Row changed; reload before editing.')
            props2 = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            if _canonical_json(props2) != preprops:
                raise HTTPException(409, 'Database changed; reload before editing.')
            values2 = _visible_values(eff2['values'] if isinstance(eff2['values'], dict) else {}, props2)
            if _canonical_json(values2) != previsible or _summary_body(drow['name'], values2, props2) != summary_body:
                raise HTTPException(409, 'Row changed; reload before editing.')
            store.commit_uploaded_note(
                title, summary_body, pages[0]['key'],
                connection=c, new_note_id=note_id, acquire_lock=False, stamp_scope=False,
                scope=scope,
            )
            norm_icon = _normalize_note_icon(icon)
            norm_cover = _normalize_note_cover(cover)
            if norm_icon or norm_cover:
                _apply_note_metadata(c, wid, note_id, norm_icon, norm_cover)
            updated_row = c.execute(
                '''UPDATE database_rows SET note_id=%s, rev=rev+1, updated=now()
                   WHERE id=%s AND database_id=%s AND workspace_id=%s AND rev=%s RETURNING rev''',
                (note_id, rid, did, wid, expected_rev),
            ).fetchone()
            if not updated_row:
                raise HTTPException(409, 'Row changed; reload before editing.')
            if values2:
                _upsert_note_properties(c, wid, note_id, values2)
            touched = c.execute(
                '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                   WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev''',
                (did, wid, expected_db_rev),
            ).fetchone()
            if not touched:
                raise HTTPException(409, 'Database changed; reload before editing.')
            return True

        _commit_linked_pages(scope, pages, apply, 'policy_lock_open_page')
        return {'note_id': note_id}

    @app.post('/api/databases/{db_id}/attach-notes')
    def attach_notes_to_database(db_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        did = identifier(db_id)
        if not isinstance(body, dict) or set(body.keys()) - {'note_ids', 'expected_db_rev'}:
            raise ValueError('Invalid attach-notes payload')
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
        expected_db_rev = _require_rev(body, 'expected_db_rev')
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
            readable = _readable_note_ids(scope, c)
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
            existing_rows = c.execute(
                'SELECT id, note_id FROM database_rows WHERE database_id=%s AND workspace_id=%s AND note_id=ANY(%s::uuid[])',
                (did, wid, note_ids),
            ).fetchall()
            existing_by_note = {str(r['note_id']): str(r['id']) for r in existing_rows}
            pos_row = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM database_rows WHERE database_id=%s AND workspace_id=%s',
                (did, wid),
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
                    '''INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,icon,cover,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,'{}'::jsonb,%s)
                       ON CONFLICT (database_id, note_id) WHERE note_id IS NOT NULL DO NOTHING
                       RETURNING id''',
                    (rid, did, wid, nid, n['title'], n['icon'], n['cover'], next_pos),
                ).fetchone()
                if inserted:
                    attached_ids.append(str(inserted['id']))
                    next_pos += 1
                else:
                    existing = c.execute(
                        'SELECT id FROM database_rows WHERE database_id=%s AND workspace_id=%s AND note_id=%s',
                        (did, wid, nid),
                    ).fetchone()
                    if not existing:
                        raise HTTPException(409, 'Database changed; reload before editing.')
                    existing_by_note[nid] = str(existing['id'])
                    already_attached.append(nid)
            new_content_rev = int(drow['content_rev'])
            if attached_ids:
                touched = c.execute(
                    '''UPDATE workspace_databases SET content_rev=content_rev+1, updated=now()
                       WHERE id=%s AND workspace_id=%s AND rev=%s RETURNING content_rev''',
                    (did, wid, expected_db_rev),
                ).fetchone()
                if not touched:
                    raise HTTPException(409, 'Database changed; reload before editing.')
                new_content_rev = int(touched['content_rev'])
            props = _canonical_properties(c, wid, drow['properties'] if isinstance(drow['properties'], list) else [])
            attached = []
            if attached_ids:
                eff_rows = c.execute(
                    _EFFECTIVE_ROWS_CTE + ' SELECT * FROM effective_rows WHERE id = ANY(%s::uuid[])',
                    (did, wid, sorted(readable), attached_ids),
                ).fetchall()
                eff_map = {str(r['id']): r for r in eff_rows}
                for rid in attached_ids:
                    eff = eff_map.get(rid)
                    if not eff:
                        raise HTTPException(404, 'Note not found')
                    attached.append(_format_row(eff, props, readable))
        return {
            'attached': attached,
            'already_attached': already_attached,
            'db_rev': int(drow['rev']),
            'content_rev': new_content_rev,
        }

    @app.get('/api/databases/{db_id}/attach-candidates')
    def attach_candidates(db_id: str, row=Depends(current), q: str = None, cursor: str = None, limit: int = 50, ids: str = None):
        import base64
        did = identifier(db_id)
        _strict_int(limit, 'limit', minimum=1, maximum=100)
        if q is not None and q != '':
            if not isinstance(q, str):
                raise ValueError('Invalid query')
            q = _plain_text(q, maximum=240, label='query')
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
                raise HTTPException(404, 'Database not found')
            if not c.execute(
                'SELECT 1 FROM workspace_databases WHERE id=%s AND workspace_id=%s',
                (did, wid),
            ).fetchone():
                raise HTTPException(404, 'Database not found')
            readable = _readable_note_ids(scope, c)
            if not readable:
                return {'items': [], 'next_cursor': None, 'has_more': False}
            base_sql = '''SELECT n.id, n.title, n.icon,
                            EXISTS(SELECT 1 FROM database_rows r
                                   WHERE r.database_id=%s AND r.workspace_id=%s AND r.note_id=n.id) AS already_linked
                     FROM notes n
                     WHERE n.workspace_id=%s AND NOT n.deleted AND n.id=ANY(%s::uuid[])'''
            if selected_ids is not None:
                chosen = [nid for nid in selected_ids if nid in readable]
                if not chosen:
                    return {'items': [], 'next_cursor': None, 'has_more': False}
                rows = c.execute(
                    base_sql + ' ORDER BY n.title COLLATE "C" ASC, n.id ASC',
                    (did, wid, wid, chosen),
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
            params = [did, wid, wid, sorted(readable)]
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

    @app.get('/api/properties')
    def list_workspace_properties(row=Depends(current)):
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            scope.member(c)
            rows = c.execute(
                'SELECT id, name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s ORDER BY name, id',
                (wid,),
            ).fetchall()
        return [_format_property_def(r) for r in rows]

    @app.post('/api/properties')
    def create_workspace_property(body: dict, row=Depends(write_guard)):
        reject_nul(body)
        if not isinstance(body, dict) or set(body.keys()) - {'id', 'name', 'type', 'options'}:
            raise ValueError('Invalid property payload')
        if body.get('type') not in ('select', 'multi_select') and body.get('options') is not None:
            raise ValueError('Options are only supported for select fields')
        validated = validate_properties([body])
        prop = validated[0]
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            existing = c.execute(
                'SELECT id FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s',
                (wid, prop['id']),
            ).fetchone()
            if existing:
                raise HTTPException(409, 'property_id_in_use')
            _assert_fresh_property_allowed(c, wid, prop['id'])
            rec = c.execute(
                '''INSERT INTO workspace_property_definitions(workspace_id, id, name, type, options, rev)
                   VALUES(%s, %s, %s, %s, %s::jsonb, 1)
                   ON CONFLICT (workspace_id, id) DO NOTHING
                   RETURNING id, name, type, options, rev''',
                (wid, prop['id'], prop['name'], prop['type'],
                 json.dumps(prop.get('options', []), ensure_ascii=False)),
            ).fetchone()
            if not rec:
                raise HTTPException(409, 'property_id_in_use')
        return _format_property_def(rec)

    @app.put('/api/properties/{prop_id}')
    def update_workspace_property(prop_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        if not isinstance(prop_id, str) or not PROP_ID_RE.fullmatch(prop_id):
            raise ValueError('Invalid property id')
        if not isinstance(body, dict) or set(body.keys()) - {'name', 'options', 'expected_rev'}:
            raise ValueError('Invalid property update payload')
        expected_rev = _require_rev(body, 'expected_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
            scope.can_create(c)
            cur = c.execute(
                'SELECT id, name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s AND id=%s FOR UPDATE',
                (wid, prop_id),
            ).fetchone()
            if not cur:
                raise HTTPException(404, 'Property not found')
            if int(cur['rev']) != expected_rev:
                raise HTTPException(409, 'Property changed; reload before editing.')
            if cur['type'] not in ('select', 'multi_select') and 'options' in body and body.get('options') is not None:
                raise ValueError('Options are only supported for select fields')
            candidate = {
                'id': prop_id,
                'name': body.get('name', cur['name']),
                'type': cur['type'],
            }
            if cur['type'] in ('select', 'multi_select'):
                candidate['options'] = body.get('options', cur['options'] if isinstance(cur['options'], list) else [])
            validated = validate_properties([candidate])[0]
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
                # Workspace-wide destructive option removal is owner-gated before probing data.
                scope.admin(c)
                removed_list = sorted(removed)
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
                used_rows = c.execute(
                    '''SELECT 1 FROM database_rows r
                       WHERE r.workspace_id=%s AND r.note_id IS NULL AND (
                         (jsonb_typeof(r.values->%s)='string' AND r.values->>%s = ANY(%s::text[]))
                         OR (jsonb_typeof(r.values->%s)='array' AND EXISTS (
                           SELECT 1 FROM jsonb_array_elements_text(r.values->%s) e WHERE e = ANY(%s::text[])
                         ))
                       ) LIMIT 1''',
                    (wid, prop_id, prop_id, removed_list, prop_id, prop_id, removed_list),
                ).fetchone()
                if used_notes or used_rows:
                    raise HTTPException(409, 'option_remap_required')
            options_changed = not _json_equal(new_options, old_options)
            if validated['name'] == cur['name'] and not options_changed:
                return _format_property_def(cur)
            rec = c.execute(
                '''UPDATE workspace_property_definitions
                   SET name=%s, options=%s::jsonb, rev=rev+1, updated=now()
                   WHERE workspace_id=%s AND id=%s RETURNING id, name, type, options, rev''',
                (validated['name'],
                 json.dumps(validated.get('options', []) if cur['type'] in ('select', 'multi_select') else [], ensure_ascii=False),
                 wid, prop_id),
            ).fetchone()
            if options_changed:
                c.execute(
                    '''UPDATE workspace_databases d SET rev=rev+1, updated=now()
                       WHERE d.workspace_id=%s
                         AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.properties) p WHERE p->>'id'=%s)''',
                    (wid, prop_id),
                )
        return _format_property_def(rec)

    @app.get('/api/notes/{note_id}/properties')
    def get_note_properties(note_id: str, row=Depends(current)):
        nid = identifier(note_id)
        scope = row['scope']
        wid = scope.principal.workspace_id
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.member(c)
            readable = _readable_note_ids(scope, c)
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
                'SELECT id, name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s ORDER BY name, id',
                (wid,),
            ).fetchall()
            db_rows = c.execute(
                '''SELECT d.id, d.name, d.icon, d.rev AS db_rev, d.content_rev, d.properties,
                          r.id AS row_id, r.rev AS row_rev
                   FROM database_rows r
                   JOIN workspace_databases d ON d.id=r.database_id AND d.workspace_id=r.workspace_id
                   WHERE r.workspace_id=%s AND r.note_id=%s
                   ORDER BY d.name, d.id''',
                (wid, nid),
            ).fetchall()
            catalog = {r['id']: r for r in def_rows}
            props = dict(np_row['properties']) if np_row and isinstance(np_row['properties'], dict) else {}
            rev = int(np_row['rev']) if np_row else 0
            definitions = [_format_property_def(r) for r in def_rows]
            databases = [
                {
                    'id': str(d['id']),
                    'name': d['name'],
                    'icon': d['icon'],
                    'db_rev': int(d['db_rev']),
                    'content_rev': int(d['content_rev']),
                    'row_id': str(d['row_id']),
                    'row_rev': int(d['row_rev']),
                    'properties': _canonical_properties(
                        c, wid, d['properties'] if isinstance(d['properties'], list) else [], catalog,
                    ),
                }
                for d in db_rows
            ]
        return {
            'note_id': nid,
            'properties_rev': rev,
            'properties': props,
            'definitions': definitions,
            'databases': databases,
        }

    @app.put('/api/notes/{note_id}/properties')
    def update_note_properties(note_id: str, body: dict, row=Depends(write_guard)):
        reject_nul(body)
        nid = identifier(note_id)
        if not isinstance(body, dict) or set(body.keys()) - {'properties', 'expected_rev'}:
            raise ValueError('Invalid note properties payload')
        patch = body.get('properties')
        if not isinstance(patch, dict):
            raise ValueError('properties must be an object')
        if 'expected_rev' not in body:
            raise ValueError('Invalid expected_rev')
        expected_rev = _property_rev(body.get('expected_rev'), 'expected_rev')
        scope = row['scope']
        wid = scope.principal.workspace_id
        with mutation(scope, False) as c:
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
                raise HTTPException(409, 'Properties changed; reload before editing.')
            current_props = dict(cur_np['properties']) if cur_np and isinstance(cur_np['properties'], dict) else {}
            def_rows = c.execute(
                'SELECT id, name, type, options, rev FROM workspace_property_definitions WHERE workspace_id=%s',
                (wid,),
            ).fetchall()
            defs = [_format_property_def(r) for r in def_rows]
            changes = _validate_row_patch(patch, defs, existing_values=current_props)
            next_props, next_rev, changed = _upsert_note_properties(c, wid, nid, changes)
            if changed:
                _bump_linked_db_content_revs(c, wid, nid)
        return {
            'note_id': nid,
            'properties_rev': next_rev,
            'properties': next_props,
            'changed': changed,
        }
