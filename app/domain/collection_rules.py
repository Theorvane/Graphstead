"""Pure collection/view/property validation, projections and stable stamps.

No SQL, storage, FastAPI or request globals belong in this module.
"""
from . import cover_rules as cover_value_rules
import hashlib
import json
import math
import re
import unicodedata
import uuid
from datetime import date
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from fractions import Fraction
from urllib.parse import urlsplit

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
SUMMARY_OPS = {'sum', 'avg', 'populated_count'}
SUMMARY_OPS_OPTIONAL = SUMMARY_OPS | {'none'}
MAX_SUMMARIES = MAX_PROPERTIES * 4
SUMMARY_AVG_PRECISION = 34
SUMMARY_MAX_DIGITS = 4096
BUILTIN_FIELDS = {'title', 'created', 'updated', 'position'}
UNSET = object()

_PROPERTY_KEYS = {'id', 'name', 'type', 'options'}
_VIEW_KEYS = {
    'id', 'name', 'kind', 'visible_properties', 'widths', 'filters', 'filter_match', 'sorts',
    'group_by', 'date_property_id', 'summaries',
}
_FILTER_OPS = {
    'contains', 'equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'between',
    'in', 'any', 'all', 'is_empty', 'is_not_empty',
}

_STARTER_TEMPLATES_KO = {
    'tasks': {
        'icon': 'i:check',
        'default_view_kind': 'board',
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
        ],
        'sample_items': [
            {'title': 'LLM Wiki 아키텍처 정리', 'icon': 'i:sense', 'values': {'status': '진행 중', 'priority': '높음', 'tags': ['기획', '개발']}},
            {'title': 'MCP 도구 권한 점검', 'icon': 'i:lock', 'values': {'status': '할 일', 'priority': '보통', 'tags': ['버그']}},
            {'title': '첫 지식 베이스 세팅', 'icon': 'i:spark', 'values': {'status': '완료', 'priority': '낮음', 'tags': ['개발']}},
        ],
    },
    'wiki_hub': {
        'icon': 'i:book',
        'default_view_kind': 'gallery',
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
        'sample_items': [
            {'title': 'Graphstead RAG 파이프라인 개요', 'icon': 'i:spark', 'cover': 'gradient-ocean', 'values': {'category': '가이드', 'status': '확정', 'tags': ['RAG', 'Wiki']}},
            {'title': '지식 그래프 설계 원칙', 'icon': 'i:links', 'cover': 'gradient-lavender', 'values': {'category': '개념', 'status': '검토 중', 'tags': ['Wiki']}},
        ],
    },
    'blank': {
        'icon': 'i:table',
        'default_view_kind': 'table',
        'properties': [],
        'sample_items': [],
    },
}

_STARTER_TEMPLATES_EN = {
    'tasks': {
        'icon': 'i:check',
        'default_view_kind': 'board',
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
        ],
        'sample_items': [
            {'title': 'LLM Wiki architecture notes', 'icon': 'i:sense', 'values': {'status': 'In progress', 'priority': 'High', 'tags': ['Planning', 'Development']}},
            {'title': 'MCP tool permission audit', 'icon': 'i:lock', 'values': {'status': 'To do', 'priority': 'Medium', 'tags': ['Bug']}},
            {'title': 'Initial knowledge base setup', 'icon': 'i:spark', 'values': {'status': 'Done', 'priority': 'Low', 'tags': ['Development']}},
        ],
    },
    'wiki_hub': {
        'icon': 'i:book',
        'default_view_kind': 'gallery',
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
        'sample_items': [
            {'title': 'Graphstead RAG pipeline overview', 'icon': 'i:spark', 'cover': 'gradient-ocean', 'values': {'category': 'Guide', 'status': 'Approved', 'tags': ['RAG', 'Wiki']}},
            {'title': 'Knowledge graph design principles', 'icon': 'i:links', 'cover': 'gradient-lavender', 'values': {'category': 'Concept', 'status': 'In review', 'tags': ['Wiki']}},
        ],
    },
    'blank': {
        'icon': 'i:table',
        'default_view_kind': 'table',
        'properties': [],
        'sample_items': [],
    },
}

STARTER_TEMPLATES = _STARTER_TEMPLATES_KO
STARTER_TEMPLATES_EN = _STARTER_TEMPLATES_EN


def template_for(lang: str, key: str) -> dict:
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
            raise ValueError('Invalid character in collection input')


def reject_label_chars(value: str):
    for ch in value:
        if unicodedata.category(ch) in ('Cc', 'Cf'):
            raise ValueError('Invalid control character')


def plain_text(value, *, minimum=1, maximum=MAX_TEXT, label='value'):
    if not isinstance(value, str):
        raise ValueError(f'Invalid {label}')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError(f'Invalid {label}') from None
    if '\x00' in value or value != value.strip() or not minimum <= len(value) <= maximum:
        raise ValueError(f'Invalid {label}')
    reject_label_chars(value)
    return value


def valid_date_string(value):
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
                reject_label_chars(val)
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


def validate_cell_value(prop: dict, value, *, existing=UNSET):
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
            reject_label_chars(item)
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
        if not valid_date_string(value):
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
        reject_label_chars(value)
        return value
    reject_label_chars(value)
    return value


def validate_item_values(values, properties: list[dict], *, existing_values=None) -> dict:
    if values is None:
        return {}
    if not isinstance(values, dict):
        raise ValueError('Item values must be an object')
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
        existing = existing_map[k] if k in existing_map else UNSET
        clean[k] = validate_cell_value(by_id[k], v, existing=existing)
    return clean


def validate_item_patch(values, properties: list[dict], *, existing_values=None) -> dict:
    if not isinstance(values, dict):
        raise ValueError('Item values must be an object')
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
        existing = existing_map[k] if k in existing_map else UNSET
        changes[k] = None if v is None else validate_cell_value(by_id[k], v, existing=existing)
    return changes


def visible_values(values, properties: list[dict]) -> dict:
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


def strict_rev(value, label='expected_rev'):
    if type(value) is not int or value < 1 or value > 9223372036854775807:
        raise ValueError(f'Invalid {label}')
    return value


def require_rev(body: dict, key: str):
    if key not in body:
        raise ValueError(f'{key} is required')
    return strict_rev(body.get(key), key)


def strict_int(value, label, minimum=0, maximum=None):
    if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f'Invalid {label}')
    return value


def property_rev(value, label='expected_rev'):
    return strict_int(value, label, minimum=0, maximum=9223372036854775807)


def json_equal(left, right):
    try:
        return json.dumps(left, sort_keys=True, ensure_ascii=False, separators=(',', ':')) == json.dumps(
            right, sort_keys=True, ensure_ascii=False, separators=(',', ':')
        )
    except (TypeError, ValueError):
        return False


def normalize_note_icon(value):
    return strict_icon(value).removeprefix('e:')


def normalize_note_cover(value):
    return cover_value_rules.normalize_note_cover(value)


def expected_cover_value(value):
    return cover_value_rules.legacy_cover_value(value)


def item_title(value, *, default=None, current=None):
    if value is None or value == '':
        if default is not None:
            return default
        if current is not None:
            return current
        return '제목 없음'
    if not isinstance(value, str):
        raise ValueError('Invalid item title')
    title = value.strip()
    if not 1 <= len(title) <= 200:
        raise ValueError('Item title requires 1–200 characters')
    return title


def strict_icon(value, label='icon'):
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > 16:
        raise ValueError(f'Invalid {label}')
    if '\x00' in value:
        raise ValueError(f'Invalid {label}')
    return value


def strict_cover(value):
    return cover_value_rules.strict_cover(value)


def collection_name(value):
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError('Collection name requires 1–100 characters')
    name = value.strip()
    if not 1 <= len(name) <= 100:
        raise ValueError('Collection name requires 1–100 characters')
    return name


def collection_description(value):
    if value is None:
        return ''
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError('Invalid description')
    value = value.strip()
    if len(value) > 300:
        raise ValueError('Description must be at most 300 characters')
    return value


def summary_body(collection_name_value, values, properties):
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
    body = f"## {collection_name_value}\n" + ('\n'.join(prop_lines) if prop_lines else '') + '\n\n'
    if len(body.encode('utf-8')) > 262144 or '\x00' in body:
        raise ValueError('Note exceeds 256 KiB')
    return body


def view_names(lang='ko'):
    if lang == 'en':
        return {'table': 'Table', 'board': 'Board', 'gallery': 'Gallery', 'list': 'List', 'calendar': 'Calendar'}
    return {'table': '표', 'board': '보드', 'gallery': '갤러리', 'list': '목록', 'calendar': '캘린더'}


def derive_virtual_views(properties, fallback_view_kind, lang='ko'):
    names = view_names(lang)
    property_ids = [p['id'] for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)]
    return [
        {
            'id': 'view-' + kind,
            'name': names[kind],
            'kind': kind,
            'visible_properties': list(property_ids),
            'widths': {},
            'filters': [],
            'filter_match': 'and',
            'sorts': [],
            'group_by': None,
            'date_property_id': None,
            'summaries': [],
        }
        for kind in ('table', 'board', 'gallery', 'list')
    ]


def fallback_kind_of(row):
    value = row.get('fallback_view_kind') if hasattr(row, 'get') else row['fallback_view_kind']
    return value if value in VIEW_TYPES else 'table'


def effective_views(row, lang='ko'):
    props = row.get('properties') if hasattr(row, 'get') else row['properties']
    props = props if isinstance(props, list) else []
    stored = row.get('views') if hasattr(row, 'get') else row['views']
    fallback = fallback_kind_of(row)
    stored_default = row.get('default_view_id') if hasattr(row, 'get') else row.get('default_view_id')
    if isinstance(stored, list) and stored:
        views = stored
        ids = [v.get('id') for v in views if isinstance(v, dict)]
        if stored_default in ids:
            return views, stored_default, effective_default_kind(row)
        match = next((v.get('id') for v in views if isinstance(v, dict) and v.get('kind') == fallback), None)
        return views, match if match is not None else (ids[0] if ids else None), effective_default_kind(row)
    views = derive_virtual_views(props, fallback, lang)
    return views, 'view-' + fallback, fallback


def effective_default_kind(row) -> str:
    stored = row.get('views') if hasattr(row, 'get') else row['views']
    fallback = fallback_kind_of(row)
    stored_default = row.get('default_view_id') if hasattr(row, 'get') else row.get('default_view_id')
    if isinstance(stored, list) and stored:
        ids = [v.get('id') for v in stored if isinstance(v, dict)]
        selected = stored_default if stored_default in ids else None
        if selected is None:
            match = next((v.get('id') for v in stored if isinstance(v, dict) and v.get('kind') == fallback), None)
            selected = match if match is not None else (ids[0] if ids else None)
        for view in stored:
            if isinstance(view, dict) and view.get('id') == selected:
                kind = view.get('kind')
                if kind in VIEW_KINDS:
                    return kind
    return fallback


def format_collection(row, item_count: int, document_count: int, lang='ko') -> dict:
    props = row['properties'] if isinstance(row['properties'], list) else []
    views, default_view_id, default_kind = effective_views(row, lang)
    return {
        'id': str(row['id']),
        'workspace_id': str(row['workspace_id']),
        'name': row['name'],
        'icon': row['icon'],
        'description': row['description'],
        'properties': props,
        'views': views,
        'default_view_id': default_view_id,
        'default_view_kind': default_kind,
        'rev': int(row['rev']),
        'content_rev': int(row['content_rev']),
        'created': row['created'],
        'updated': row['updated'],
        'item_count': int(item_count),
        'document_count': int(document_count),
    }


def format_item(row, properties=None, readable_notes=None) -> dict:
    props = properties if isinstance(properties, list) else []
    values = visible_values(row['values'], props) if properties is not None else (
        row['values'] if isinstance(row['values'], dict) else {}
    )
    note_id = None
    raw_linked = row.get('note_id') if hasattr(row, 'get') else row['note_id']
    if raw_linked:
        raw_note = str(raw_linked)
        if readable_notes is not None and raw_note in readable_notes:
            note_id = raw_note
    raw_pos = row['visible_position'] if hasattr(row, 'get') and row.get('visible_position') is not None else row['position']
    out = {
        'id': str(row['id']),
        'collection_id': str(row['collection_id']),
        'note_id': note_id,
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'values': values,
        'position': int(raw_pos),
        'rev': int(row['rev']),
        'created': row['created'],
        'updated': row['updated'],
    }
    if note_id and hasattr(row, 'get'):
        out['note_rev'] = int(row['note_rev']) if row.get('note_rev') is not None else None
        out['properties_rev'] = int(row['properties_rev']) if row.get('properties_rev') is not None else 0
    return out


def iso_stamp(value) -> str:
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


def canonical_json(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def sha256_json(value) -> str:
    return hashlib.sha256(canonical_json(value).encode('utf-8')).hexdigest()


def effective_item_stamp(row, properties=None) -> str:
    """Stable stamp over the public effective item projection."""
    props = properties if isinstance(properties, list) else []
    raw_values = row['values'] if isinstance(row['values'], dict) else {}
    values = visible_values(raw_values, props) if properties is not None else raw_values
    raw_pos = row['visible_position'] if row.get('visible_position') is not None else row['position']
    return sha256_json([
        str(row['workspace_id']), str(row['collection_id']), str(row['id']),
        row['title'], row['icon'], row['cover'], values, int(raw_pos),
        int(row.get('rev') or 1),
        str(row['note_id']) if row.get('note_id') else None,
        int(row['note_rev']) if row.get('note_rev') is not None else None,
        int(row['properties_rev']) if row.get('properties_rev') is not None else 0,
        iso_stamp(row['updated']),
    ])


def effective_collection_stamp(row, properties=None) -> str:
    props = properties if isinstance(properties, list) else (
        row['properties'] if isinstance(row['properties'], list) else []
    )
    views = row.get('views') if hasattr(row, 'get') else row['views']
    return sha256_json([
        str(row['workspace_id']), str(row['id']), row['name'], row['icon'],
        row['description'], fallback_kind_of(row), props,
        int(row.get('rev') or 1), int(row.get('content_rev') or 1),
        views if isinstance(views, list) else [],
        row.get('default_view_id'), iso_stamp(row['updated']),
    ])


def format_definition(row) -> dict:
    options = []
    if row['type'] in ('select', 'multi_select'):
        options = [dict(o) for o in (row['options'] if isinstance(row['options'], list) else []) if isinstance(o, dict)]
    return {
        'id': row['id'],
        'name': row['name'],
        'type': row['type'],
        'options': options,
        'rev': int(row['rev']) if row.get('rev') is not None else 1,
    }


def normalize_application_item(properties, cells, *, create: bool, old_values=None) -> dict:
    """Merge validated typed agent cells; kept here for reuse without SQL imports."""
    prop_map = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    if not isinstance(cells, list) or len(cells) > MAX_PROPERTIES:
        raise ValueError('Invalid cells')
    if create:
        merged = {}
    else:
        if old_values is not None and not isinstance(old_values, dict):
            raise ValueError('Unmappable item values')
        merged = dict(old_values or {})
    seen = set()
    for cell in cells:
        if not isinstance(cell, dict) or set(cell.keys()) != {'property_id', 'value'}:
            raise ValueError('Invalid cell')
        pid = cell['property_id']
        if not isinstance(pid, str) or pid not in prop_map or pid in seen:
            raise ValueError('Invalid or duplicate cell property')
        seen.add(pid)
        value = cell['value']
        if value is None:
            if create:
                raise ValueError('Null cell not allowed on create')
            merged.pop(pid, None)
            continue
        existing = merged[pid] if (not create and pid in merged) else UNSET
        merged[pid] = validate_cell_value(prop_map[pid], value, existing=existing)
    if create:
        clean = validate_item_values(merged, properties)
        if canonical_json(clean) != canonical_json(merged):
            raise ValueError('Lossy item values')
        return clean
    return merged


def item_snapshot(row, properties) -> dict:
    prop_map = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    ordered = [p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)]
    raw_values = row['values'] if isinstance(row['values'], dict) else {}
    values = {k: v for k, v in raw_values.items() if k in prop_map}
    cells = []
    for prop in ordered:
        if prop['id'] in values:
            value = values[prop['id']]
            if type(value) is int and abs(value) > 9007199254740991:
                value = str(value)
            cells.append({
                'property_id': prop['id'],
                'name': prop['name'],
                'type': prop['type'],
                'value': value,
            })
    position = row.get('visible_position') if hasattr(row, 'get') else None
    if position is None:
        position = row['position']
    return {
        'title': row['title'],
        'icon': row['icon'],
        'cover': row['cover'],
        'position': int(position),
        'cells': cells,
    }


def deterministic_document_id(item_id: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'graphstead:collection-item-document:' + item_id))


# ---- Query validation (pure) ----

def field_ref(raw, prop_map, *, allow_builtins=True):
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


def option_set(prop):
    return {o.get('value') for o in (prop.get('options') or []) if isinstance(o, dict) and isinstance(o.get('value'), str)}


def _validate_option_value(prop, value, *, max_len=60, check_options=True):
    value = plain_text(value, maximum=max_len, label='option')
    if check_options:
        options = option_set(prop)
        if options and value not in options:
            raise ValueError('Unknown select option')
    return value


def validate_filter_clause(raw, prop_map, *, check_options=True):
    if not isinstance(raw, dict) or set(raw.keys()) - {'field', 'op', 'value'}:
        raise ValueError('Invalid filter clause')
    if 'field' not in raw or 'op' not in raw:
        raise ValueError('Invalid filter clause')
    ref = field_ref(raw.get('field'), prop_map)
    op = raw.get('op')
    if not isinstance(op, str) or op not in _FILTER_OPS:
        raise ValueError('Invalid filter operator')
    has_value = 'value' in raw and raw.get('value') is not None
    if op in ('is_empty', 'is_not_empty'):
        if has_value:
            raise ValueError('Filter does not take a value')
        if ref['kind'] == 'builtin' and ref['name'] in ('created', 'updated', 'position'):
            raise ValueError(f'Invalid filter operator for {ref["name"]}')
        return {'field': ref, 'op': op, 'value': None}
    if 'value' not in raw:
        raise ValueError('Filter requires a value')
    value = raw.get('value')
    if ref['kind'] == 'builtin':
        name = ref['name']
        if name == 'title':
            if op not in ('contains', 'equals', 'not_equals'):
                raise ValueError('Invalid filter operator for title')
            return {'field': ref, 'op': op, 'value': plain_text(value, maximum=240, label='filter value')}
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
            if not valid_date_string(value):
                raise ValueError('Invalid date filter')
            return {'field': ref, 'op': op, 'value': value}
        if op == 'between':
            if (not isinstance(value, list) or len(value) != 2
                    or not all(valid_date_string(v) for v in value) or value[0] > value[1]):
                raise ValueError('Invalid date range')
            return {'field': ref, 'op': op, 'value': value}
        raise ValueError('Invalid filter operator')

    pid = ref['id']
    prop = prop_map[pid]
    ptype = prop['type']
    if ptype in ('text', 'url'):
        if op not in ('contains', 'equals', 'not_equals'):
            raise ValueError('Invalid filter operator for text')
        return {'field': ref, 'op': op, 'value': plain_text(value, maximum=MAX_TEXT, label='filter value')}
    if ptype == 'select':
        if op in ('equals', 'not_equals'):
            return {'field': ref, 'op': op, 'value': _validate_option_value(
                prop, value, check_options=check_options)}
        if op == 'in':
            if not isinstance(value, list) or not 1 <= len(value) <= MAX_OPTIONS:
                raise ValueError('Invalid select list filter')
            vals = []
            for item in value:
                val = _validate_option_value(prop, item, check_options=check_options)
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
                val = _validate_option_value(prop, item, check_options=check_options)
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
            if not valid_date_string(value):
                raise ValueError('Invalid date filter')
            return {'field': ref, 'op': op, 'value': value}
        if op == 'between':
            if (not isinstance(value, list) or len(value) != 2
                    or not all(valid_date_string(v) for v in value) or value[0] > value[1]):
                raise ValueError('Invalid date range')
            return {'field': ref, 'op': op, 'value': value}
        raise ValueError('Invalid filter operator for date')
    raise ValueError('Unsupported filter property')


def validate_filters(raw, prop_map, *, match='and', check_options=True):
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
    return [validate_filter_clause(clause, prop_map, check_options=check_options)
            for clause in raw], match


def validate_sorts(raw, prop_map):
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_SORTS:
        raise ValueError('Sorts must contain at most 3 fields')
    out = []
    for item in raw:
        if not isinstance(item, dict) or set(item.keys()) != {'field', 'direction'}:
            raise ValueError('Invalid sort')
        ref = field_ref(item.get('field'), prop_map)
        direction = item.get('direction')
        if direction not in ('asc', 'desc'):
            raise ValueError('Invalid sort direction')
        out.append({'field': ref, 'direction': direction})
    return out


def validate_group_by(raw, prop_map):
    if raw is None:
        return None
    ref = field_ref(raw, prop_map, allow_builtins=False)
    pid = ref['id']
    if prop_map[pid]['type'] not in ('select', 'checkbox'):
        raise ValueError('Grouping requires a select or checkbox field')
    return pid


def validate_summaries(raw, prop_map):
    """Validate optional per-property numeric summaries for collection queries.

    Each item must be {"property_id": str, "op": str}. Only declared numeric
    properties of the current collection are accepted; "none" disables a
    summary entry without computing anything.
    """
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) > MAX_SUMMARIES:
        raise ValueError('Invalid summaries')
    clean = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict) or set(item.keys()) != {'property_id', 'op'}:
            raise ValueError('Invalid summary')
        pid = item.get('property_id')
        op = item.get('op')
        if not isinstance(pid, str) or pid not in prop_map:
            raise ValueError('Unknown summary property')
        prop = prop_map[pid]
        if not isinstance(prop, dict) or prop.get('type') != 'number':
            raise ValueError('Summary property must be numeric')
        if not isinstance(op, str) or op not in SUMMARY_OPS_OPTIONAL:
            raise ValueError('Invalid summary operation')
        key = (pid, op)
        if key in seen:
            raise ValueError('Duplicate summary')
        seen.add(key)
        if op != 'none':
            clean.append({'property_id': pid, 'op': op})
    return clean


def validate_view_summaries(raw, prop_map):
    """Validate saved per-view numeric summary preferences.

    Stores one active operation per numeric property; ``none`` removes the
    preference, matching the query contract's allowlist.
    """
    clean = validate_summaries(raw, prop_map)
    if clean is None:
        return []
    seen = set()
    for item in clean:
        if item['property_id'] in seen:
            raise ValueError('Duplicate summary property')
        seen.add(item['property_id'])
    return clean


def canonical_decimal(value) -> str:
    """Render a finite summary number as an exact canonical decimal string.

    The supported wire representation is a plain base-10 fixed-point string
    (never scientific notation) with no leading '+', no '-0', and no trailing
    fractional zeros or bare '.'. Zero is "0". Results whose coefficient and
    fixed-point exponent span exceed SUMMARY_MAX_DIGITS are rejected with
    ValueError instead of allocating an unbounded string.
    """
    if isinstance(value, Decimal):
        number = value
    elif type(value) is int:
        number = Decimal(value)
    else:
        raise ValueError('Invalid summary number')
    if not number.is_finite():
        raise ValueError('Invalid summary number')
    if number == 0:
        return '0'
    sign, digits_tuple, exponent = number.as_tuple()
    if not isinstance(exponent, int):
        raise ValueError('Invalid summary number')
    if len(digits_tuple) + abs(exponent) > SUMMARY_MAX_DIGITS:
        raise ValueError('Summary exceeds supported decimal precision')
    digits = ''.join(str(digit) for digit in digits_tuple)
    if exponent >= 0:
        text = digits + ('0' * exponent)
    else:
        point = len(digits) + exponent
        if point > 0:
            fraction = digits[point:].rstrip('0')
            text = digits[:point] + ('.' + fraction if fraction else '')
        else:
            fraction = (('0' * (-point)) + digits).rstrip('0')
            text = '0' + ('.' + fraction if fraction else '')
    return ('-' + text) if sign else text


def canonical_summary_average(total, populated_count) -> str:
    """Exact terminating or bounded half-even average as canonical decimal string.

    Uses exact Python Decimal/Fraction arithmetic from SQL numeric SUM and COUNT,
    never PostgreSQL numeric avg() (which can round to integer scale). Exact
    terminating expansions are preserved within SUMMARY_MAX_DIGITS; repeating
    expansions are rounded to SUMMARY_AVG_PRECISION significant digits with
    ROUND_HALF_EVEN. Results beyond SUMMARY_MAX_DIGITS raise ValueError.
    """
    if type(populated_count) is not int or populated_count <= 0:
        raise ValueError('Invalid summary divisor')
    if not isinstance(total, Decimal) or not total.is_finite():
        raise ValueError('Invalid summary number')
    canonical_decimal(total)
    fraction = Fraction(total) / populated_count
    denominator = fraction.denominator
    twos = fives = 0
    rest = denominator
    while rest % 2 == 0:
        rest //= 2
        twos += 1
    while rest % 5 == 0:
        rest //= 5
        fives += 1
    if rest == 1:
        scale = max(twos, fives)
        if scale > SUMMARY_MAX_DIGITS:
            raise ValueError('Summary exceeds supported decimal precision')
        scaled = fraction.numerator * (2 ** (scale - twos)) * (5 ** (scale - fives))
        if len(str(abs(scaled))) > SUMMARY_MAX_DIGITS:
            raise ValueError('Summary exceeds supported decimal precision')
        sign = 1 if scaled < 0 else 0
        digits = tuple(int(ch) for ch in str(abs(scaled)))
        return canonical_decimal(Decimal((sign, digits, -scale)))
    with localcontext() as ctx:
        ctx.prec = SUMMARY_AVG_PRECISION
        ctx.rounding = ROUND_HALF_EVEN
        rounded = total / Decimal(populated_count)
    return canonical_decimal(rounded)


def validate_date_property(raw, prop_map, *, required=False):
    if raw is None:
        if required:
            raise ValueError('date_property_id is required')
        return None
    if isinstance(raw, dict):
        ref = field_ref(raw, prop_map, allow_builtins=False)
        pid = ref['id']
    else:
        pid = raw
    if not isinstance(pid, str) or pid not in prop_map or prop_map[pid]['type'] != 'date':
        raise ValueError('Invalid date_property_id')
    return pid


def validate_views(views, properties, lang='ko', *, check_options=True) -> list[dict]:
    if not isinstance(views, list) or len(views) > MAX_VIEWS:
        raise ValueError('Views must be a list of at most 20 views')
    prop_map = {p['id']: p for p in properties if isinstance(p, dict) and isinstance(p.get('id'), str)}
    names = view_names(lang)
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
        filters, match = validate_filters(
            raw.get('filters'), prop_map, match=raw_filter_match, check_options=check_options)
        sorts = validate_sorts(raw.get('sorts'), prop_map)
        group_by = validate_group_by(raw.get('group_by'), prop_map)
        date_property_id = validate_date_property(raw.get('date_property_id'), prop_map)
        if kind == 'calendar' and date_property_id is None:
            raise ValueError('Calendar view requires a date property')
        summaries = validate_view_summaries(raw.get('summaries'), prop_map)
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
            'summaries': summaries,
        })
    return clean


def normalize_canonical_properties(raw_props, catalog) -> list[dict]:
    """Collection presentation order/local labels with canonical catalog type/options."""
    out = []
    for raw in raw_props or []:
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


def rewrite_item_values(values, removed_ids, option_maps, new_map):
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


def views_reference_options(views, prop_id, removed_values) -> bool:
    """True if any saved view filter references a removed option for a property."""
    if not isinstance(views, list):
        return False
    removed = {value for value in removed_values if isinstance(value, str)}
    if not removed:
        return False
    for view in views:
        if not isinstance(view, dict):
            continue
        filters = view.get('filters')
        if not isinstance(filters, list):
            continue
        for clause in filters:
            if not isinstance(clause, dict):
                continue
            ref = clause.get('field')
            if not isinstance(ref, dict):
                continue
            kind = ref.get('kind', ref.get('source'))
            ref_id = ref.get('id', ref.get('property_id'))
            if kind != 'property' or ref_id != prop_id:
                continue
            op = clause.get('op')
            value = clause.get('value')
            if op in ('equals', 'not_equals'):
                if isinstance(value, str) and value in removed:
                    return True
            elif op in ('in', 'any', 'all'):
                if isinstance(value, list) and any(
                        isinstance(item, str) and item in removed for item in value):
                    return True
    return False


def views_reference_unavailable_options(views, prop_id, available_values) -> bool:
    """True if any saved view filter references an option outside the available set."""
    if not isinstance(views, list):
        return False
    available = {value for value in available_values if isinstance(value, str)}
    for view in views:
        if not isinstance(view, dict):
            continue
        filters = view.get('filters')
        if not isinstance(filters, list):
            continue
        for clause in filters:
            if not isinstance(clause, dict):
                continue
            ref = clause.get('field')
            if not isinstance(ref, dict):
                continue
            kind = ref.get('kind', ref.get('source'))
            ref_id = ref.get('id', ref.get('property_id'))
            if kind != 'property' or ref_id != prop_id:
                continue
            op = clause.get('op')
            value = clause.get('value')
            if op in ('equals', 'not_equals'):
                if isinstance(value, str) and value not in available:
                    return True
            elif op in ('in', 'any', 'all'):
                if isinstance(value, list) and any(
                        isinstance(item, str) and item not in available for item in value):
                    return True
    return False


def rewrite_views_for_schema(views, old_props, new_props, option_maps):
    """Rewrite stored view references after a schema transition.

    Raises ValueError('view_dependency') for a broken calendar date field and
    ValueError('option_remap_required') when the rewritten view is invalid.
    """
    new_map = {p['id']: p for p in new_props if isinstance(p, dict) and isinstance(p.get('id'), str)}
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
                    raise ValueError('view_dependency')
                v['date_property_id'] = None
        if 'summaries' in v:
            raw_summaries = v.get('summaries')
            v['summaries'] = [
                item for item in raw_summaries
                if isinstance(item, dict)
                and isinstance(item.get('property_id'), str)
                and item['property_id'] in new_map
                and new_map[item['property_id']].get('type') == 'number'
            ] if isinstance(raw_summaries, list) else []
        try:
            validated = validate_views([v], new_props)
        except ValueError:
            raise ValueError('option_remap_required') from None
        rewritten.append(validated[0])
    return rewritten


def resolve_views_for_write(cur, body, next_props, rewritten_stored_views, lang='ko'):
    """Resolve stored views, default ID and fallback kind for create/update."""
    stored = rewritten_stored_views if rewritten_stored_views is not None else (
        cur.get('views') if cur and isinstance(cur.get('views'), list) else []
    )
    fallback = fallback_kind_of(cur) if cur else 'table'
    default_id = cur.get('default_view_id') if cur else None

    if 'views' in body:
        supplied = validate_views(body.get('views'), next_props, lang)
        stored = supplied
        if stored:
            ids = [v['id'] for v in stored]
            if 'default_view_id' in body and body.get('default_view_id') is not None:
                candidate = body.get('default_view_id')
                if not isinstance(candidate, str) or candidate not in ids:
                    raise ValueError('Invalid default_view_id')
                default_id = candidate
            else:
                if default_id not in ids:
                    match = next((v['id'] for v in stored if v['kind'] == fallback), None)
                    default_id = match if match is not None else ids[0]
        else:
            if 'default_view_id' in body and body.get('default_view_id') is not None:
                raise ValueError('Invalid default_view_id')
            default_id = None
    elif 'default_view_id' in body:
        candidate = body.get('default_view_id')
        if stored:
            if candidate is None:
                default_id = None
            else:
                ids = [v.get('id') for v in stored]
                if not isinstance(candidate, str) or candidate not in ids:
                    raise ValueError('Invalid default_view_id')
                default_id = candidate
        else:
            if candidate is None:
                default_id = None
            else:
                derived = derive_virtual_views(next_props, fallback, lang)
                ids = [v['id'] for v in derived]
                if not isinstance(candidate, str) or candidate not in ids:
                    raise ValueError('Invalid default_view_id')
                stored = json.loads(json.dumps(derived))
                default_id = candidate

    if stored:
        ids = [v.get('id') for v in stored]
        if default_id not in ids:
            default_id = None
        chosen = next((v for v in stored if isinstance(v, dict) and v.get('id') == default_id), None)
        if chosen is None and default_id is not None:
            default_id = None
        if chosen is not None:
            kind = chosen.get('kind')
            fallback = kind if kind in VIEW_TYPES else 'table'
        elif default_id is None:
            match = next((v for v in stored if isinstance(v, dict) and v.get('kind') == fallback), None)
            if match is not None:
                default_id = match['id']
                fallback = match.get('kind', fallback)
            else:
                default_id = stored[0]['id']
                first_kind = stored[0].get('kind')
                fallback = first_kind if first_kind in VIEW_TYPES else 'table'
    else:
        if default_id is not None:
            default_id = None
    return stored, default_id, fallback
