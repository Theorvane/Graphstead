"""Strictly AccessScope-bounded read and human-approved proposal tools."""
import json
import math
import re
import unicodedata
from datetime import datetime, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException

from . import databases_api, read_service
from .infra.storage import db

MAX_ARG_BYTES = 4_096
MAX_RESULT_BYTES = 12_288
MAX_TOTAL_RESULT_BYTES = 65_536
MAX_BODY_CHARS = 8_000
MAX_LIST_LIMIT = 50
MAX_GRAPH_NOTES = 400
MAX_GRAPH_BYTES = 2_000_000
MAX_SAFE_INT = 9007199254740991
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
STAMP_RE = re.compile(r'^[0-9a-f]{64}$')

_UUID_SCHEMA = {
    'type': 'string',
    'pattern': '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
}
_REV_SCHEMA = {'type': 'integer', 'minimum': 1, 'maximum': MAX_SAFE_INT}
_STAMP_SCHEMA = {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}
_PID_SCHEMA = {'type': 'string', 'pattern': '^[a-z0-9][a-z0-9_-]{0,47}$'}
_OPTION_SCHEMA = {
    'type': 'object',
    'properties': {
        'value': {'type': 'string', 'minLength': 1, 'maxLength': 60},
        'color': {
            'type': 'string',
            'enum': ['gray', 'blue', 'green', 'yellow', 'red', 'purple', 'pink', 'orange'],
        },
    },
    'required': ['value', 'color'],
    'additionalProperties': False,
}
_PROPERTY_SCHEMA = {
    'type': 'object',
    'properties': {
        'id': _PID_SCHEMA,
        'name': {'type': 'string', 'minLength': 1, 'maxLength': 60},
        'type': {
            'type': 'string',
            'enum': ['text', 'select', 'multi_select', 'number', 'date', 'checkbox', 'url'],
        },
        'options': {
            'anyOf': [
                {'type': 'array', 'items': _OPTION_SCHEMA, 'minItems': 0, 'maxItems': 40},
                {'type': 'null'},
            ],
        },
    },
    'required': ['id', 'name', 'type', 'options'],
    'additionalProperties': False,
}
_CELL_SCHEMA = {
    'type': 'object',
    'properties': {
        'property_id': _PID_SCHEMA,
        'value': {
            'anyOf': [
                {'type': 'string', 'minLength': 1, 'maxLength': 300},
                {'type': 'boolean'},
                {'type': 'number'},
                {
                    'type': 'array',
                    'items': {'type': 'string', 'minLength': 1, 'maxLength': 60},
                    'minItems': 0,
                    'maxItems': 20,
                },
                {'type': 'null'},
            ],
        },
    },
    'required': ['property_id', 'value'],
    'additionalProperties': False,
}
_FIELD_REF_SCHEMA = {
    'anyOf': [
        {'type': 'string', 'minLength': 1, 'maxLength': 48},
        {
            'type': 'object',
            'properties': {
                'kind': {'type': 'string', 'enum': ['builtin', 'property']},
                'name': {'anyOf': [{'type': 'string', 'minLength': 1, 'maxLength': 16}, {'type': 'null'}]},
                'id': {'anyOf': [_PID_SCHEMA, {'type': 'null'}]},
            },
            'required': ['kind', 'name', 'id'],
            'additionalProperties': False,
        },
    ],
}
_FILTER_VALUE_SCHEMA = {
    'anyOf': [
        {'type': 'string', 'minLength': 1, 'maxLength': 300},
        {'type': 'number'},
        {'type': 'boolean'},
        {
            'type': 'array',
            'items': {
                'anyOf': [
                    {'type': 'string', 'minLength': 1, 'maxLength': 300},
                    {'type': 'number'},
                    {'type': 'boolean'},
                ],
            },
            'minItems': 0,
            'maxItems': 40,
        },
        {'type': 'null'},
    ],
}
_FILTER_SCHEMA = {
    'type': 'object',
    'properties': {
        'field': _FIELD_REF_SCHEMA,
        'op': {
            'type': 'string',
            'enum': [
                'contains', 'equals', 'not_equals', 'gt', 'gte', 'lt', 'lte',
                'between', 'in', 'any', 'all', 'is_empty', 'is_not_empty',
            ],
        },
        'value': _FILTER_VALUE_SCHEMA,
    },
    'required': ['field', 'op', 'value'],
    'additionalProperties': False,
}
_SORT_SCHEMA = {
    'type': 'object',
    'properties': {
        'field': _FIELD_REF_SCHEMA,
        'direction': {'type': 'string', 'enum': ['asc', 'desc']},
    },
    'required': ['field', 'direction'],
    'additionalProperties': False,
}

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
    {
        'name': 'get_page_tree',
        'description': 'List readable immediate child pages for roots, a visible parent UUID, or an exact NFC title path. Returns bounded pagination and visible child indicators.',
        'parameters': {
            'type': 'object',
            'properties': {
                'parent_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
                'path': {
                    'anyOf': [
                        {
                            'type': 'array',
                            'items': {'type': 'string', 'minLength': 1, 'maxLength': 180},
                            'minItems': 1,
                            'maxItems': 32,
                        },
                        {'type': 'null'},
                    ],
                },
                'limit': {'anyOf': [{'type': 'integer', 'minimum': 1, 'maximum': 50}, {'type': 'null'}]},
                'offset': {'anyOf': [{'type': 'integer', 'minimum': 0, 'maximum': 10000}, {'type': 'null'}]},
            },
            'required': ['parent_id', 'path', 'limit', 'offset'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'get_database_schema',
        'description': 'Inspect one workspace database schema and its opaque schema stamp.',
        'parameters': {
            'type': 'object',
            'properties': {'database_id': _UUID_SCHEMA},
            'required': ['database_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'query_database_rows',
        'description': 'Query workspace database rows with literal search, typed filters, sorts, grouping and bounded pagination.',
        'parameters': {
            'type': 'object',
            'properties': {
                'database_id': _UUID_SCHEMA,
                'query': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 240},
                        {'type': 'null'},
                    ],
                },
                'q': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 240},
                        {'type': 'null'},
                    ],
                },
                'filters': {
                    'anyOf': [
                        {'type': 'array', 'items': _FILTER_SCHEMA, 'maxItems': 12},
                        {'type': 'null'},
                    ],
                },
                'sorts': {
                    'anyOf': [
                        {'type': 'array', 'items': _SORT_SCHEMA, 'maxItems': 3},
                        {'type': 'null'},
                    ],
                },
                'group_by': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 48},
                        {'type': 'null'},
                    ],
                },
                'limit': {'anyOf': [{'type': 'integer', 'minimum': 1, 'maximum': 50}, {'type': 'null'}]},
                'offset': {'anyOf': [{'type': 'integer', 'minimum': 0, 'maximum': 10000}, {'type': 'null'}]},
            },
            'required': ['database_id', 'query', 'q', 'filters', 'sorts', 'group_by', 'limit', 'offset'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_page',
        'description': 'Propose creating one page; requires explicit human approval before any change is applied.',
        'parameters': {
            'type': 'object',
            'properties': {
                'parent_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
                'title': {'type': 'string', 'minLength': 1, 'maxLength': 180},
                'body': {'type': 'string', 'minLength': 0, 'maxLength': 4096},
                'icon': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 16},
                        {'type': 'null'},
                    ],
                },
            },
            'required': ['parent_id', 'title', 'body', 'icon'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'update_page',
        'description': 'Propose updating one page title or body; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': _UUID_SCHEMA,
                'expected_rev': _REV_SCHEMA,
                'mode': {'type': 'string', 'enum': ['append', 'replace', 'patch']},
                'title': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 180},
                        {'type': 'null'},
                    ],
                },
                'body': {'type': 'string', 'minLength': 0, 'maxLength': 4096},
                'find': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 4096},
                        {'type': 'null'},
                    ],
                },
            },
            'required': ['note_id', 'expected_rev', 'mode', 'title', 'body', 'find'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'move_page',
        'description': 'Propose moving one page to a new parent; requires workspace owner and explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'note_id': _UUID_SCHEMA,
                'expected_rev': _REV_SCHEMA,
                'parent_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
            },
            'required': ['note_id', 'expected_rev', 'parent_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'trash_page',
        'description': 'Propose moving one page to Trash and revoking its active share links; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {'note_id': _UUID_SCHEMA, 'expected_rev': _REV_SCHEMA},
            'required': ['note_id', 'expected_rev'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_database',
        'description': 'Propose creating one explicit workspace database with no sample rows; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'name': {'type': 'string', 'minLength': 1, 'maxLength': 100},
                'description': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 300},
                        {'type': 'null'},
                    ],
                },
                'icon': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 16},
                        {'type': 'null'},
                    ],
                },
                'default_view': {'type': 'string', 'enum': ['table', 'board', 'gallery', 'list']},
                'properties': {
                    'type': 'array',
                    'items': _PROPERTY_SCHEMA,
                    'minItems': 0,
                    'maxItems': 30,
                },
            },
            'required': ['name', 'description', 'icon', 'default_view', 'properties'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'add_database_property',
        'description': 'Propose appending one property to a database schema; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'database_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'property': _PROPERTY_SCHEMA,
            },
            'required': ['database_id', 'expected_schema', 'property'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_database_row',
        'description': 'Propose creating one database row; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'database_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'title': {'type': 'string', 'minLength': 1, 'maxLength': 200},
                'icon': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 16},
                        {'type': 'null'},
                    ],
                },
                'cover': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 64},
                        {'type': 'null'},
                    ],
                },
                'values': {'type': 'array', 'items': _CELL_SCHEMA, 'minItems': 0, 'maxItems': 30},
            },
            'required': ['database_id', 'expected_schema', 'title', 'icon', 'cover', 'values'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'update_database_row',
        'description': 'Propose updating one database row; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'database_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'row_id': _UUID_SCHEMA,
                'expected_row': _STAMP_SCHEMA,
                'title': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 1, 'maxLength': 200},
                        {'type': 'null'},
                    ],
                },
                'icon': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 16},
                        {'type': 'null'},
                    ],
                },
                'cover': {
                    'anyOf': [
                        {'type': 'string', 'minLength': 0, 'maxLength': 64},
                        {'type': 'null'},
                    ],
                },
                'values': {'type': 'array', 'items': _CELL_SCHEMA, 'minItems': 0, 'maxItems': 30},
            },
            'required': [
                'database_id', 'expected_schema', 'row_id', 'expected_row',
                'title', 'icon', 'cover', 'values',
            ],
            'additionalProperties': False,
        },
    },
    {
        'name': 'delete_database_row',
        'description': 'Propose permanently deleting one database row while leaving its linked page intact; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'database_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'row_id': _UUID_SCHEMA,
                'expected_row': _STAMP_SCHEMA,
            },
            'required': ['database_id', 'expected_schema', 'row_id', 'expected_row'],
            'additionalProperties': False,
        },
    },
]

TOOL_BY_NAME = {t['name']: t for t in TOOL_DEFS}
ALL_TOOL_NAMES = tuple(TOOL_BY_NAME.keys())
WORKSPACE_READ_TOOL_NAMES = (
    'get_workspace_info', 'list_notes', 'read_note', 'search_notes',
    'get_graph_neighbors', 'get_backlinks', 'list_databases', 'extract_tasks',
    'get_page_tree', 'get_database_schema', 'query_database_rows',
)
PROPOSAL_TOOL_NAMES = (
    'create_page', 'update_page', 'move_page', 'trash_page',
    'create_database', 'add_database_property', 'create_database_row',
    'update_database_row', 'delete_database_row',
)
EDITOR_TOOL_NAMES = WORKSPACE_READ_TOOL_NAMES + (
    'create_page', 'update_page', 'trash_page',
    'create_database', 'add_database_property', 'create_database_row',
    'update_database_row', 'delete_database_row',
)
OWNER_TOOL_NAMES = WORKSPACE_READ_TOOL_NAMES + PROPOSAL_TOOL_NAMES

SCOPE_TOOLS = {
    'workspace': WORKSPACE_READ_TOOL_NAMES,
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
    'get_page_tree': ('문서 트리 조회', 'Browse page tree'),
    'get_database_schema': ('데이터베이스 구조 조회', 'Inspect database schema'),
    'query_database_rows': ('데이터베이스 행 조회', 'Query database rows'),
    'create_page': ('문서 만들기', 'Create page'),
    'update_page': ('문서 수정', 'Update page'),
    'move_page': ('문서 이동', 'Move page'),
    'trash_page': ('휴지통으로 이동', 'Move page to Trash'),
    'create_database': ('데이터베이스 만들기', 'Create database'),
    'add_database_property': ('속성 추가', 'Add property'),
    'create_database_row': ('행 만들기', 'Create row'),
    'update_database_row': ('행 수정', 'Update row'),
    'delete_database_row': ('행 영구 삭제', 'Permanently delete row'),
}


def _workspace_tool_names(role=None, durable=False):
    if durable is True and role == 'owner':
        return OWNER_TOOL_NAMES
    if durable is True and role == 'editor':
        return EDITOR_TOOL_NAMES
    return WORKSPACE_READ_TOOL_NAMES


def allowed_tool_defs(scope_mode: str, role=None, durable: bool = False) -> list[dict]:
    if scope_mode == 'workspace':
        names = _workspace_tool_names(role, durable)
    else:
        names = SCOPE_TOOLS.get(scope_mode, ())
    return [TOOL_BY_NAME[n] for n in names]


def responses_tools(scope_mode: str, role=None, durable: bool = False) -> list[dict]:
    return [
        {
            'type': 'function',
            'name': t['name'],
            'description': t['description'],
            'parameters': t['parameters'],
            'strict': True,
        }
        for t in allowed_tool_defs(scope_mode, role, durable)
    ]


def chat_completion_tools(scope_mode: str, role=None, durable: bool = False) -> list[dict]:
    return [
        {
            'type': 'function',
            'function': {
                'name': t['name'],
                'description': t['description'],
                'parameters': t['parameters'],
            },
        }
        for t in allowed_tool_defs(scope_mode, role, durable)
    ]


def _no_dup_object(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError('Duplicate key')
        out[k] = v
    return out


def _check_argument_tree(value, depth: int = 0):
    if depth > 6:
        raise ValueError('Nested arguments')
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or '\x00' in key:
                raise ValueError('Invalid key')
            try:
                key.encode('utf-8')
            except UnicodeEncodeError:
                raise ValueError('Invalid text') from None
            _check_argument_tree(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _check_argument_tree(item, depth + 1)
    elif isinstance(value, str):
        if '\x00' in value:
            raise ValueError('Invalid text')
        try:
            value.encode('utf-8')
        except UnicodeEncodeError:
            raise ValueError('Invalid text') from None
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError('Non-finite number')
    elif value is None or isinstance(value, (bool, int)):
        return
    else:
        raise ValueError('Unsupported argument value')


def parse_arguments(raw_args: str) -> dict:
    if not isinstance(raw_args, str):
        raise ValueError('Invalid arguments')
    try:
        encoded_args = raw_args.encode('utf-8')
    except UnicodeEncodeError:
        raise ValueError('Invalid text') from None
    if len(encoded_args) > MAX_ARG_BYTES:
        raise ValueError('Arguments too large')
    stripped = raw_args.strip() or '{}'
    parsed = json.loads(stripped, object_pairs_hook=_no_dup_object, parse_constant=lambda _x: (_ for _ in ()).throw(ValueError('Non-finite number')))
    if not isinstance(parsed, dict):
        raise ValueError('Arguments must be an object')
    _check_argument_tree(parsed)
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


def _strict_uuid(value) -> str:
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise ValueError('Invalid UUID')
    if str(UUID(value)) != value:
        raise ValueError('Invalid UUID')
    return value


def _canonical_json(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _iso_stamp(value) -> str:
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


def _schema_stamp(row) -> str:
    props = row['properties'] if isinstance(row['properties'], list) else []
    views = row.get('views') if hasattr(row, 'get') else row['views']
    payload = [
        str(row['workspace_id']), str(row['id']), row['name'], row['icon'],
        row['description'], row['default_view'], props,
        int(row.get('rev') or 1), int(row.get('content_rev') or 1),
        views if isinstance(views, list) else [],
        row.get('default_view_id'), _iso_stamp(row['updated']),
    ]
    import hashlib
    return hashlib.sha256(_canonical_json(payload).encode('utf-8')).hexdigest()


def _row_stamp(row) -> str:
    values = row['values'] if isinstance(row['values'], dict) else {}
    payload = [
        str(row['workspace_id']), str(row['database_id']), str(row['id']),
        row['title'], row['icon'], row['cover'], values, int(row['position']),
        int(row.get('rev') or 1),
        str(row['note_id']) if row['note_id'] else None, _iso_stamp(row['updated']),
    ]
    import hashlib
    return hashlib.sha256(_canonical_json(payload).encode('utf-8')).hexdigest()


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
        role: str | None = None,
        durable: bool = False,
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
        self.role = role
        self.durable = durable
        self.proposal_candidate = None
        self.total_bytes = 0
        self._reserve = 0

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

    def _static_allowed_names(self):
        if self.scope_mode == 'workspace':
            return _workspace_tool_names(self.role, self.durable)
        return SCOPE_TOOLS.get(self.scope_mode, ())

    def _result_budget(self) -> int:
        return max(0, min(MAX_RESULT_BYTES, MAX_TOTAL_RESULT_BYTES - self.total_bytes - max(0, self._reserve)))

    def _fit_page(self, base: dict, list_key: str, items: list[dict], offset: int, has_more: bool) -> dict:
        budget = self._result_budget()

        def encoded_len(data):
            return len(json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))

        if not items:
            data = {**base, list_key: [], 'next_offset': offset if has_more else None}
            if encoded_len(data) <= budget:
                return data
            return {'error': 'result_too_large'}
        for n in range(len(items), 0, -1):
            more = has_more or n < len(items)
            data = {**base, list_key: items[:n], 'next_offset': offset + n if more else None}
            if encoded_len(data) <= budget:
                return data
        return {'error': 'result_too_large'}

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

        allowed_names = self._static_allowed_names()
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

        self._reserve = reserve
        try:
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
        finally:
            self._reserve = 0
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
                    """SELECT d.id, d.name, d.description, d.default_view, d.default_view_id,
                              d.views, d.rev, d.content_rev,
                              (SELECT count(*) FROM database_rows r WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id) AS row_count
                       FROM workspace_databases d
                       WHERE d.workspace_id=%s
                       ORDER BY d.updated DESC, d.id LIMIT 30""",
                    (self.scope.principal.workspace_id,),
                ).fetchall()
            dbs = []
            for r in rows:
                _views, default_view_id = databases_api._effective_views(r)
                dbs.append({
                    'id': str(r['id']),
                    'name': r['name'],
                    'description': _clamp_str(r['description'] or '', 300),
                    'row_count': int(r['row_count']),
                    'default_view': r['default_view'],
                    'default_view_id': default_view_id,
                    'default_view_kind': databases_api.effective_default_kind(r),
                    'rev': int(r['rev']),
                    'content_rev': int(r['content_rev']),
                })
            self._record_step(name, 'done', f'{len(dbs)}개' if self.lang == 'ko' else f'{len(dbs)} db(s)')
            return {'databases': dbs, 'count': len(dbs)}

        if name == 'get_page_tree':
            parent_id = args.get('parent_id')
            path = args.get('path')
            if parent_id is not None:
                parent_id = _strict_uuid(parent_id)
            limit = args.get('limit')
            if limit is None:
                limit = 20
            elif type(limit) is not int or limit < 1 or limit > MAX_LIST_LIMIT:
                raise ValueError('Invalid limit')
            offset = args.get('offset')
            if offset is None:
                offset = 0
            elif type(offset) is not int or offset < 0 or offset > 10000:
                raise ValueError('Invalid offset')
            if path is not None:
                if parent_id is not None:
                    raise ValueError('Path and parent_id are mutually exclusive')
                if not isinstance(path, list) or not 1 <= len(path) <= 32:
                    raise ValueError('Invalid path')
                cleaned_path = []
                for segment in path:
                    if not isinstance(segment, str) or not 1 <= len(segment) <= 180:
                        raise ValueError('Invalid path segment')
                    if '\x00' in segment or any(ord(ch) < 32 for ch in segment):
                        raise ValueError('Invalid path segment')
                    if unicodedata.normalize('NFC', segment) != segment or segment != segment.strip():
                        raise ValueError('Invalid path segment')
                    cleaned_path.append(segment)
                path = cleaned_path
            with db() as c:
                allowed = self._current_bounds(c)
                allowed_set = set(allowed)
                wid = self.scope.principal.workspace_id
                parent_obj = None
                path_entries = []
                path_complete = True
                if path is not None:
                    current_parent = None
                    visited_path = set()
                    for segment in path:
                        if current_parent is None:
                            rows = c.execute(
                                """SELECT id, title, rev FROM notes
                                   WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])
                                     AND parent_id IS NULL AND title=%s
                                   ORDER BY title, id LIMIT 11""",
                                (wid, allowed, segment),
                            ).fetchall()
                        else:
                            rows = c.execute(
                                """SELECT id, title, rev FROM notes
                                   WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])
                                     AND parent_id=%s AND title=%s
                                   ORDER BY title, id LIMIT 11""",
                                (wid, allowed, current_parent, segment),
                            ).fetchall()
                        if not rows:
                            self._record_step(name, 'error', 'unavailable')
                            return {'error': 'unavailable'}
                        if len(rows) > 1:
                            candidates = [str(r['id']) for r in rows[:10]]
                            self.sources.update(candidates)
                            self._record_step(name, 'error', 'ambiguous_path')
                            return {'error': 'ambiguous_path', 'candidates': candidates}
                        row = rows[0]
                        nid = str(row['id'])
                        if nid in visited_path:
                            self._record_step(name, 'error', 'unavailable')
                            return {'error': 'unavailable'}
                        visited_path.add(nid)
                        entry = {'id': nid, 'title': row['title'], 'rev': int(row['rev'])}
                        path_entries.append(entry)
                        self.sources.add(nid)
                        current_parent = nid
                        parent_obj = entry
                    target_parent = current_parent
                    path_complete = True
                elif parent_id is not None:
                    if parent_id not in allowed_set:
                        self._record_step(name, 'error', 'unavailable')
                        return {'error': 'unavailable'}
                    prow = c.execute(
                        """SELECT id, title, rev, parent_id FROM notes
                           WHERE workspace_id=%s AND NOT deleted AND id=%s AND id=ANY(%s::uuid[])""",
                        (wid, parent_id, allowed),
                    ).fetchone()
                    if not prow:
                        self._record_step(name, 'error', 'unavailable')
                        return {'error': 'unavailable'}
                    target_parent = str(prow['id'])
                    parent_obj = {'id': target_parent, 'title': prow['title'], 'rev': int(prow['rev'])}
                    self.sources.add(target_parent)
                    chain = []
                    seen = set()
                    cursor = target_parent
                    while cursor:
                        if cursor in seen:
                            path_complete = False
                            break
                        seen.add(cursor)
                        row = c.execute(
                            'SELECT id, workspace_id, parent_id, deleted, title, rev FROM notes WHERE id=%s',
                            (cursor,),
                        ).fetchone()
                        if (not row or str(row['workspace_id']) != str(wid) or row['deleted']
                                or str(row['id']) not in allowed_set):
                            path_complete = False
                            break
                        chain.append({'id': str(row['id']), 'title': row['title'], 'rev': int(row['rev'])})
                        self.sources.add(str(row['id']))
                        cursor = str(row['parent_id']) if row['parent_id'] else None
                    chain.reverse()
                    path_entries = chain
                    if len(chain) > 32:
                        path_entries = chain[-32:]
                        path_complete = False
                else:
                    target_parent = None
                    parent_obj = None
                    path_entries = []
                    path_complete = True
                if target_parent is None:
                    rows = c.execute(
                        """SELECT id, title, rev, icon FROM notes
                           WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])
                             AND parent_id IS NULL
                           ORDER BY title, id LIMIT %s OFFSET %s""",
                        (wid, allowed, limit + 1, offset),
                    ).fetchall()
                else:
                    rows = c.execute(
                        """SELECT id, title, rev, icon FROM notes
                           WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])
                             AND parent_id=%s
                           ORDER BY title, id LIMIT %s OFFSET %s""",
                        (wid, allowed, target_parent, limit + 1, offset),
                    ).fetchall()
                more = len(rows) > limit
                page_rows = rows[:limit]
                if more and offset + len(page_rows) > 10000:
                    self._record_step(name, 'error', 'limit_exceeded')
                    return {'error': 'limit_exceeded'}
                child_ids = [str(r['id']) for r in page_rows]
                witness = {}
                if child_ids:
                    witnesses = c.execute(
                        """SELECT DISTINCT ON (parent_id) parent_id, id FROM notes
                           WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])
                             AND parent_id=ANY(%s::uuid[])
                           ORDER BY parent_id, title, id""",
                        (wid, allowed, child_ids),
                    ).fetchall()
                    for wrow in witnesses:
                        witness[str(wrow['parent_id'])] = str(wrow['id'])
                children = []
                for row in page_rows:
                    cid = str(row['id'])
                    self.sources.add(cid)
                    has_children = cid in witness
                    if has_children:
                        self.sources.add(witness[cid])
                    children.append({
                        'id': cid,
                        'title': row['title'],
                        'rev': int(row['rev']),
                        'icon': row['icon'] or '',
                        'has_children': has_children,
                    })
            base = {'parent': parent_obj, 'path': path_entries, 'path_complete': bool(path_complete)}
            data = self._fit_page(base, 'children', children, offset, more)
            if 'error' in data:
                self._record_step(name, 'error', data['error'])
            else:
                count = len(data.get('children') or [])
                self._record_step(name, 'done', f'{count}건' if self.lang == 'ko' else f'{count} page(s)')
            return data

        if name == 'get_database_schema':
            did = _strict_uuid(args['database_id'])
            with db() as c:
                self._current_bounds(c)
                wid = self.scope.principal.workspace_id
                row = c.execute(
                    """SELECT id, workspace_id, name, description, icon, default_view,
                              default_view_id, properties, views, rev, content_rev, updated
                       FROM workspace_databases WHERE id=%s AND workspace_id=%s""",
                    (did, wid),
                ).fetchone()
                if not row:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'unavailable'}
                props = row['properties'] if isinstance(row['properties'], list) else []
                stamp = _schema_stamp(row)
                views, default_view_id = databases_api._effective_views(row)
                kind = databases_api.effective_default_kind(row)
            data = {
                'database_id': did,
                'name': row['name'],
                'description': row['description'],
                'icon': row['icon'],
                'default_view': row['default_view'],
                'default_view_id': default_view_id,
                'default_view_kind': kind,
                'views': views,
                'properties': props,
                'rev': int(row['rev']),
                'content_rev': int(row['content_rev']),
                'schema_stamp': stamp,
            }
            if len(json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')) > self._result_budget():
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            self._record_step(
                name, 'done',
                f'{len(props)}개 속성' if self.lang == 'ko' else f'{len(props)} field(s)',
            )
            return data

        if name == 'query_database_rows':
            did = _strict_uuid(args['database_id'])
            query = args.get('query')
            q = args.get('q')
            for value in (query, q):
                if value is not None:
                    if not isinstance(value, str) or not 1 <= len(value) <= 240:
                        raise ValueError('Invalid query')
                    if '\x00' in value:
                        raise ValueError('Invalid query')
                    try:
                        value.encode('utf-8')
                    except UnicodeEncodeError:
                        raise ValueError('Invalid query') from None
            if query is not None and q is not None and query != q:
                raise ValueError('Conflicting query arguments')
            term = q if q is not None else query
            limit = args.get('limit')
            if limit is None:
                limit = 20
            elif type(limit) is not int or limit < 1 or limit > MAX_LIST_LIMIT:
                raise ValueError('Invalid limit')
            offset = args.get('offset')
            if offset is None:
                offset = 0
            elif type(offset) is not int or offset < 0 or offset > 10000:
                raise ValueError('Invalid offset')
            filters = args.get('filters')
            if filters is not None and not isinstance(filters, list):
                raise ValueError('Invalid filters')
            sorts = args.get('sorts')
            if sorts is not None and not isinstance(sorts, list):
                raise ValueError('Invalid sorts')
            group_by = args.get('group_by')
            if group_by is not None and not isinstance(group_by, str):
                raise ValueError('Invalid group_by')
            with db() as c:
                self._current_bounds(c)
                wid = self.scope.principal.workspace_id
                drow = c.execute(
                    """SELECT id, workspace_id, name, description, icon, default_view,
                              default_view_id, properties, views, rev, content_rev, updated
                       FROM workspace_databases WHERE id=%s AND workspace_id=%s""",
                    (did, wid),
                ).fetchone()
                if not drow:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'unavailable'}
                stamp = _schema_stamp(drow)
                result = databases_api.run_database_query(
                    c, self.scope, drow,
                    q=term, filters=filters, sorts=sorts, group_by=group_by,
                    limit=limit, offset=offset, lang=self.lang,
                )
            rows = result['rows']
            more = result['has_more']
            if more and offset + len(rows) > 10000:
                self._record_step(name, 'error', 'limit_exceeded')
                return {'error': 'limit_exceeded'}
            props = result['properties']
            items = []
            for row in rows:
                items.append({
                    'row_id': str(row['id']),
                    'title': row['title'],
                    'icon': row['icon'],
                    'cover': row['cover'],
                    'values': databases_api._visible_values(row['values'], props),
                    'position': int(row['position']),
                    'rev': int(row['rev']),
                    'row_stamp': _row_stamp(row),
                })
            base = {
                'database_id': did,
                'schema_stamp': stamp,
                'rev': int(drow['rev']),
                'content_rev': int(drow['content_rev']),
                'row_count': result['row_count'],
                'matched_count': result['matched_count'],
                'group_totals': result['group_totals'],
            }
            data = self._fit_page(base, 'rows', items, offset, more)
            if 'error' in data:
                self._record_step(name, 'error', data['error'])
            else:
                count = len(data.get('rows') or [])
                self._record_step(name, 'done', f'{count}건' if self.lang == 'ko' else f'{count} row(s)')
            return data

        if name in PROPOSAL_TOOL_NAMES:
            with db() as c:
                self._current_bounds(c)
                if self.scope_mode != 'workspace' or not self.durable:
                    self._record_step(name, 'error', 'not_allowed')
                    return {'error': 'tool_unavailable'}
                if getattr(self.scope.principal, 'token_id', None):
                    self._record_step(name, 'error', 'not_allowed')
                    return {'error': 'tool_unavailable'}
                wid = self.scope.principal.workspace_id
                uid = self.scope.principal.user_id
                member = c.execute(
                    'SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                    (wid, uid),
                ).fetchone()
                live_role = member['role'] if member else None
                if live_role not in ('editor', 'owner'):
                    self._record_step(name, 'error', 'not_allowed')
                    return {'error': 'tool_unavailable'}
                if name == 'move_page' and live_role != 'owner':
                    self._record_step(name, 'error', 'not_allowed')
                    return {'error': 'tool_unavailable'}
                new_entity_id = str(uuid4()) if name in ('create_page', 'create_database', 'create_database_row') else None
                from . import agent_actions
                try:
                    plan = agent_actions.prepare_action(c, self.scope, name, args, new_entity_id)
                except HTTPException as exc:
                    if exc.status_code in (401, 403, 409):
                        raise
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'unavailable'}
                except ValueError:
                    self._record_step(name, 'error', 'invalid_arguments')
                    return {'error': 'invalid_arguments'}
                self.proposal_candidate = {
                    'kind': name,
                    'args': args,
                    'new_entity_id': new_entity_id,
                    'digest': agent_actions.plan_digest(plan),
                    'source_ids': plan['source_ids'],
                }
                for source_id in plan['source_ids']:
                    self.sources.add(source_id)
            self._record_step(name, 'done', '검토 필요' if self.lang == 'ko' else 'review required')
            return {'status': 'requires_review'}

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
