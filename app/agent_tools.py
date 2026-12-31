"""Strictly AccessScope-bounded read and human-approved proposal tools."""
import json
import math
import re
import time
import unicodedata
from datetime import datetime, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException

from .domain import cover_rules
from . import chat_outbox, collection_store, property_store, read_service
from .chunking import tasks as markdown_tasks
from .domain import collection_rules as rules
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

_TEMPLATE_CELL_SCHEMA = {
    'type': 'object',
    'properties': {
        'id': _PID_SCHEMA,
        'value': {
            'anyOf': [
                {'type': 'string', 'minLength': 1, 'maxLength': 300},
                {'type': 'number'},
                {'type': 'boolean'},
                {
                    'type': 'array',
                    'items': {'type': 'string', 'minLength': 1, 'maxLength': 60},
                    'minItems': 0,
                    'maxItems': 20,
                },
            ],
        },
    },
    'required': ['id', 'value'],
    'additionalProperties': False,
}
_TEMPLATE_PROPERTIES_SCHEMA = {
    'anyOf': [
        {'type': 'array', 'items': _TEMPLATE_CELL_SCHEMA, 'minItems': 0, 'maxItems': 30},
        {'type': 'null'},
    ],
}
_TEMPLATE_COLLECTIONS_SCHEMA = {
    'anyOf': [
        {'type': 'array', 'items': _UUID_SCHEMA, 'minItems': 0, 'maxItems': 20},
        {'type': 'null'},
    ],
}
_TEMPLATE_NULLABLE_TEXT = lambda minimum, maximum: {
    'anyOf': [
        {'type': 'string', 'minLength': minimum, 'maxLength': maximum},
        {'type': 'null'},
    ],
}

TASK_RE = re.compile(r'^\s*[-*]\s+\[([ xX])\]\s+(.+)$', re.MULTILINE)

TOOL_DEFS = [
    {
        'name': 'get_workspace_info',
        'description': 'Return the active workspace ID, name, caller role, and counts of visible local notes and workspace collections.',
        'parameters': {
            'type': 'object',
            'properties': {},
            'required': [],
            'additionalProperties': False,
        },
    },
    {
        'name': 'list_notes',
        'description': 'List visible notes in the active scope (title/revision metadata only, no body content, sorted by most recently updated). The optional query is a literal case-insensitive title substring filter. Use this for inventory questions like "what notes exist?", then read_note for content.',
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
        'description': 'Read a prefix of a single visible note by UUID (up to 8000 characters and the remaining tool result byte budget). Reports truncated=true and partial coverage when the body does not fit; call list_notes or search_notes first if you do not have the UUID and never claim a note body is empty without reading it.',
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
        'description': 'Search visible notes across titles, headings, and body content using hybrid semantic+keyword retrieval or literal keyword search. Returns bounded snippets and reports whether semantic retrieval was available.',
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
        'name': 'list_collections',
        'description': 'List collections in the active workspace with name, description, item counts, and default view.',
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
        'name': 'list_note_templates',
        'description': 'List shared workspace note templates (id, revision, name, description, icon, updated) without bodies. Workspace scope only; requires live workspace membership.',
        'parameters': {
            'type': 'object',
            'properties': {
                'offset': {'anyOf': [{'type': 'integer', 'minimum': 0, 'maximum': 10000}, {'type': 'null'}]},
                'limit': {'anyOf': [{'type': 'integer', 'minimum': 1, 'maximum': 50}, {'type': 'null'}]},
            },
            'required': ['offset', 'limit'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'get_note_template',
        'description': 'Read one shared workspace note template by UUID with a bounded Markdown body excerpt from the supplied character offset. Reports truncated and next_offset; template UUIDs are not note sources.',
        'parameters': {
            'type': 'object',
            'properties': {
                'template_id': _UUID_SCHEMA,
                'offset': {'anyOf': [{'type': 'integer', 'minimum': 0, 'maximum': 262144}, {'type': 'null'}]},
            },
            'required': ['template_id', 'offset'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'get_collection_schema',
        'description': 'Inspect one workspace collection schema and its opaque schema stamp.',
        'parameters': {
            'type': 'object',
            'properties': {'collection_id': _UUID_SCHEMA},
            'required': ['collection_id'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'query_collection_items',
        'description': 'Query workspace collection items with literal search, typed filters, sorts, grouping and bounded pagination.',
        'parameters': {
            'type': 'object',
            'properties': {
                'collection_id': _UUID_SCHEMA,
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
            'required': ['collection_id', 'q', 'filters', 'sorts', 'group_by', 'limit', 'offset'],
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
        'name': 'create_collection',
        'description': 'Propose creating one explicit workspace collection with no sample items; requires explicit human approval.',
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
                'default_view_kind': {'type': 'string', 'enum': ['table', 'board', 'gallery', 'list']},
                'properties': {
                    'type': 'array',
                    'items': _PROPERTY_SCHEMA,
                    'minItems': 0,
                    'maxItems': 30,
                },
            },
            'required': ['name', 'description', 'icon', 'default_view_kind', 'properties'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'add_collection_property',
        'description': 'Propose appending one property to a collection schema; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'collection_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'property': _PROPERTY_SCHEMA,
            },
            'required': ['collection_id', 'expected_schema', 'property'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_collection_item',
        'description': 'Propose creating one collection item; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'collection_id': _UUID_SCHEMA,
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
                        {'type': 'string', 'minLength': 0, 'maxLength': 64,
                         'description': 'Empty, an existing preset ID, or an authorized cover:<32 hex> handle. Never a URL or CSS.'},
                        {'type': 'null'},
                    ],
                },
                'values': {'type': 'array', 'items': _CELL_SCHEMA, 'minItems': 0, 'maxItems': 30},
                'create_document': {'type': 'boolean'},
            },
            'required': ['collection_id', 'expected_schema', 'title', 'icon', 'cover', 'values', 'create_document'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'update_collection_item',
        'description': 'Propose updating one collection item; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'collection_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'item_id': _UUID_SCHEMA,
                'expected_item': _STAMP_SCHEMA,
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
                        {'type': 'string', 'minLength': 0, 'maxLength': 64,
                         'description': 'Empty, an existing preset ID, or an authorized cover:<32 hex> handle. Never a URL or CSS.'},
                        {'type': 'null'},
                    ],
                },
                'values': {'type': 'array', 'items': _CELL_SCHEMA, 'minItems': 0, 'maxItems': 30},
            },
            'required': [
                'collection_id', 'expected_schema', 'item_id', 'expected_item',
                'title', 'icon', 'cover', 'values',
            ],
            'additionalProperties': False,
        },
    },
    {
        'name': 'delete_collection_item',
        'description': 'Propose removing one collection item, keeping a linked document or permanently deleting a standalone item; requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'collection_id': _UUID_SCHEMA,
                'expected_schema': _STAMP_SCHEMA,
                'item_id': _UUID_SCHEMA,
                'expected_item': _STAMP_SCHEMA,
            },
            'required': ['collection_id', 'expected_schema', 'item_id', 'expected_item'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_note_template',
        'description': 'Propose creating one shared workspace note template, or saving a template by copying an existing template or readable note by reference; requires explicit human approval. Content fields are null when either source UUID is used.',
        'parameters': {
            'type': 'object',
            'properties': {
                'name': {'type': 'string', 'minLength': 1, 'maxLength': 100},
                'description': _TEMPLATE_NULLABLE_TEXT(0, 500),
                'title_pattern': _TEMPLATE_NULLABLE_TEXT(0, 512),
                'body': _TEMPLATE_NULLABLE_TEXT(0, 4096),
                'icon': _TEMPLATE_NULLABLE_TEXT(0, 16),
                'cover': _TEMPLATE_NULLABLE_TEXT(0, 64),
                'properties': _TEMPLATE_PROPERTIES_SCHEMA,
                'collection_ids': _TEMPLATE_COLLECTIONS_SCHEMA,
                'source_template_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
                'source_note_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
                'expected_rev': {'anyOf': [_REV_SCHEMA, {'type': 'null'}]},
            },
            'required': [
                'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
                'properties', 'collection_ids', 'source_template_id',
                'source_note_id', 'expected_rev',
            ],
            'additionalProperties': False,
        },
    },
    {
        'name': 'update_note_template',
        'description': 'Propose replacing all fields of one shared workspace note template with expected revision locking; existing pages stay unchanged. Requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'template_id': _UUID_SCHEMA,
                'expected_rev': _REV_SCHEMA,
                'name': {'type': 'string', 'minLength': 1, 'maxLength': 100},
                'description': _TEMPLATE_NULLABLE_TEXT(0, 500),
                'title_pattern': _TEMPLATE_NULLABLE_TEXT(0, 512),
                'body': _TEMPLATE_NULLABLE_TEXT(0, 4096),
                'icon': _TEMPLATE_NULLABLE_TEXT(0, 16),
                'cover': _TEMPLATE_NULLABLE_TEXT(0, 64),
                'properties': _TEMPLATE_PROPERTIES_SCHEMA,
                'collection_ids': _TEMPLATE_COLLECTIONS_SCHEMA,
            },
            'required': [
                'template_id', 'expected_rev', 'name', 'description', 'title_pattern',
                'body', 'icon', 'cover', 'properties', 'collection_ids',
            ],
            'additionalProperties': False,
        },
    },
    {
        'name': 'delete_note_template',
        'description': 'Propose permanently deleting one shared workspace note template; existing pages stay unchanged. Requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {'template_id': _UUID_SCHEMA, 'expected_rev': _REV_SCHEMA},
            'required': ['template_id', 'expected_rev'],
            'additionalProperties': False,
        },
    },
    {
        'name': 'create_page_from_template',
        'description': 'Propose creating one new page from a shared workspace note template; renders the title once at proposal time and requires explicit human approval.',
        'parameters': {
            'type': 'object',
            'properties': {
                'template_id': _UUID_SCHEMA,
                'expected_rev': _REV_SCHEMA,
                'parent_id': {'anyOf': [_UUID_SCHEMA, {'type': 'null'}]},
                'title': {'anyOf': [{'type': 'string', 'minLength': 0, 'maxLength': 180}, {'type': 'null'}]},
                'timezone': {'anyOf': [{'type': 'string', 'minLength': 1, 'maxLength': 64}, {'type': 'null'}]},
            },
            'required': ['template_id', 'expected_rev', 'parent_id', 'title', 'timezone'],
            'additionalProperties': False,
        },
    },
]

TOOL_BY_NAME = {t['name']: t for t in TOOL_DEFS}
ALL_TOOL_NAMES = tuple(TOOL_BY_NAME.keys())
WORKSPACE_READ_TOOL_NAMES = (
    'get_workspace_info', 'list_notes', 'read_note', 'search_notes',
    'get_graph_neighbors', 'get_backlinks', 'list_collections', 'extract_tasks',
    'get_page_tree', 'list_note_templates', 'get_note_template',
    'get_collection_schema', 'query_collection_items',
)
PROPOSAL_TOOL_NAMES = (
    'create_page', 'update_page', 'move_page', 'trash_page',
    'create_collection', 'add_collection_property', 'create_collection_item',
    'update_collection_item', 'delete_collection_item',
    'create_note_template', 'update_note_template', 'delete_note_template',
    'create_page_from_template',
)
EDITOR_TOOL_NAMES = WORKSPACE_READ_TOOL_NAMES + (
    'create_page', 'update_page', 'trash_page',
    'create_collection', 'add_collection_property', 'create_collection_item',
    'update_collection_item', 'delete_collection_item',
    'create_note_template', 'update_note_template', 'delete_note_template',
    'create_page_from_template',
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
    'list_collections': ('컬렉션 목록 조회', 'List collections'),
    'extract_tasks': ('할 일 추출', 'Extract tasks'),
    'get_page_tree': ('문서 트리 조회', 'Browse page tree'),
    'get_collection_schema': ('컬렉션 구조 확인', 'Inspect collection schema'),
    'query_collection_items': ('컬렉션 항목 조회', 'Query collection items'),
    'create_page': ('문서 만들기', 'Create page'),
    'update_page': ('문서 수정', 'Update page'),
    'move_page': ('문서 이동', 'Move page'),
    'trash_page': ('휴지통으로 이동', 'Move page to Trash'),
    'create_collection': ('컬렉션 만들기', 'Create collection'),
    'add_collection_property': ('속성 추가', 'Add property'),
    'create_collection_item': ('항목 만들기', 'Create item'),
    'update_collection_item': ('항목 수정', 'Update item'),
    'delete_collection_item': ('항목 제거', 'Remove item'),
    'list_note_templates': ('템플릿 목록 조회', 'List templates'),
    'get_note_template': ('템플릿 읽기', 'Read template'),
    'create_note_template': ('템플릿 만들기', 'Create template'),
    'update_note_template': ('템플릿 수정', 'Update template'),
    'delete_note_template': ('템플릿 삭제', 'Delete template'),
    'create_page_from_template': ('템플릿으로 문서 만들기', 'Create page from template'),
}



def validate_cover_argument(value):
    """Closed-shape validation for agent-supplied covers; never performs I/O."""
    if value is None:
        return ''
    return cover_rules.strict_cover(value)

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


def _compact_json(data) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _encoded_bytes(data) -> int:
    return len(_compact_json(data).encode('utf-8'))


def _fit_json(data: dict, limit: int = MAX_RESULT_BYTES) -> str:
    """Fit one compact result under a byte budget; prefer real evidence over errors."""
    if limit <= 0:
        return ''
    encoded = _compact_json(data)
    if len(encoded.encode('utf-8')) <= limit:
        return encoded
    slim = dict(data)
    if 'body' in slim and isinstance(slim['body'], str):
        body = slim['body']
        upper = min(len(body), MAX_BODY_CHARS)

        def build(n):
            item = dict(slim)
            item['body'] = body[:n]
            item['truncated'] = True
            return item

        lo, hi, best = 1, upper, None
        while lo <= hi:
            mid = (lo + hi) // 2
            candidate = build(mid)
            if _encoded_bytes(candidate) <= limit:
                best = candidate
                lo = mid + 1
            else:
                hi = mid - 1
        if best is not None:
            return _compact_json(best)
    for list_key in ('notes', 'hits', 'edges', 'backlinks', 'collections', 'tasks', 'children', 'items', 'templates'):
        if list_key in slim and isinstance(slim[list_key], list) and slim[list_key]:
            items = slim[list_key]
            for n in range(len(items) - 1, -1, -1):
                candidate = dict(slim)
                candidate[list_key] = items[:n]
                if 'count' in candidate:
                    candidate['count'] = n
                candidate['truncated'] = True
                if _encoded_bytes(candidate) <= limit:
                    return _compact_json(candidate)
    for fallback in (
        '{"truncated":true,"error":"result_too_large"}',
        '{"error":"budget"}',
        '{}',
    ):
        if len(fallback.encode('utf-8')) <= limit:
            return fallback
    return ''


def _extract_tasks(body: str) -> tuple[list[dict], bool]:
    body = body or ''
    partial = len(body) > MAX_BODY_CHARS
    out = []
    for item in markdown_tasks(body[:MAX_BODY_CHARS]):
        text = item['text'][:240]
        if text:
            out.append({'text': text, 'done': bool(item['done'])})
    return out, partial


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


def _schema_stamp(row, properties=None) -> str:
    return rules.effective_collection_stamp(row, properties)


def _item_stamp(row, properties=None) -> str:
    return rules.effective_item_stamp(row, properties)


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
        user_prompt: str | None = None,
        suppress_reasoning: bool = False,
        progress=None,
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
        self._cite_index = {}
        for idx, item in enumerate(self.citations):
            key = (item.get('id'), int(item.get('revision') or 1), item.get('anchor') or '', '')
            self._cite_index.setdefault(key, idx + 1)
        self.steps = steps if steps is not None else []
        self.role = role
        self.durable = durable
        self.proposal_candidate = None
        self.total_bytes = 0
        self._reserve = 0
        self.source_truncated = False
        self.last_provider_ms = None
        self._pending_step = None
        self.user_prompt = user_prompt
        self.suppress_reasoning = bool(suppress_reasoning)
        self.progress = progress
        self._live_read_note_id = None

    def _progress_checkpoint(self):
        if self.progress is not None:
            self.progress.checkpoint()

    def _progress_status(self, stage):
        if self.progress is not None:
            self.progress.status(stage)

    def _progress_update_sources(self):
        if self.progress is None:
            return
        update = getattr(self.progress, 'update_scope', None)
        if callable(update):
            update(sources=set(self.sources))

    def _live_start(self, name: str):
        if self.progress is None:
            return None
        labels = STEP_LABELS.get(name)
        if labels is None:
            return None
        label = labels[0] if self.lang == 'ko' else labels[1]
        clean = chat_outbox.sanitize_steps([{
            'tool': name,
            'label': label,
            'status': 'running',
            'detail': '',
        }])
        if (
            len(clean) != 1
            or clean[0].get('tool') != name
            or clean[0].get('status') != 'running'
            or clean[0].get('detail') != ''
        ):
            return None
        return self.progress.start(name, label)

    def _live_end(self, live_id, row):
        if self.progress is None or live_id is None or not isinstance(row, dict):
            return
        candidate = {
            'tool': row.get('tool'),
            'label': row.get('label'),
            'status': row.get('status'),
            'detail': row.get('detail'),
        }
        for key in ('target', 'duration_ms', 'partial'):
            if key in row:
                candidate[key] = row[key]
        clean = chat_outbox.sanitize_steps([candidate])
        if len(clean) != 1:
            return
        step = clean[0]
        if (
            step.get('tool') != row.get('tool')
            or step.get('status') not in ('done', 'error')
        ):
            return
        duration = step.get('duration_ms')
        if type(duration) is not int or not 0 <= duration <= 120_000:
            duration = 0
        out = {
            'tool': step['tool'],
            'label': step['label'],
            'kind': step['kind'],
            'status': step['status'],
            'detail': step['detail'],
            'duration_ms': duration,
        }
        if step.get('target'):
            out['target'] = step['target']
        if step.get('partial') is True:
            out['partial'] = True
        self._progress_update_sources()
        self.progress.end(live_id, out, sources=set(self.sources))

    def _query_target(self, value):
        """Allow only a full query fragment grounded in the current user prompt."""
        if not isinstance(value, str):
            return None
        raw = value.strip()
        if not raw:
            return None
        if chat_outbox._step_unsafe(raw):
            return None
        query_norm = re.sub(r'\s+', ' ', unicodedata.normalize('NFC', raw).casefold()).strip()
        if len(query_norm) < 2:
            return None
        if self.user_prompt is None:
            return query_norm
        prompt_norm = re.sub(
            r'\s+', ' ', unicodedata.normalize('NFC', self.user_prompt or '').casefold()
        ).strip()
        if not prompt_norm or query_norm not in prompt_norm:
            return None
        return query_norm

    def _citation_key(self, nid: str, revision: int, anchor: str, passage_key: str | None = None):
        return (nid, int(revision or 1), anchor or '', passage_key or '')

    def _peek_citation_index(self, nid: str, revision: int, anchor: str, passage_key: str | None = None) -> int:
        key = self._citation_key(nid, revision, anchor, passage_key)
        return self._cite_index.get(key, len(self.citations) + 1)

    def _add_citation(self, nid: str, title: str, heading: str, anchor: str, snippet: str, revision: int, passage_key: str | None = None) -> int:
        key = self._citation_key(nid, revision, anchor, passage_key)
        existing = self._cite_index.get(key)
        if existing is not None:
            return existing
        ref = len(self.citations) + 1
        self._cite_index[key] = ref
        self.citations.append({
            'id': nid,
            'title': title,
            'heading': heading or title,
            'anchor': anchor or '',
            'snippet': _clamp_str(snippet, 480),
            'revision': int(revision or 1),
        })
        return ref

    def _record_step(self, tool: str, status: str, detail: str, *, target: str | None = None,
                     summary: str | None = None, partial: bool = False):
        labels = STEP_LABELS.get(tool)
        if labels is None:
            label = '알 수 없는 도구' if self.lang == 'ko' else 'Unknown tool'
        else:
            label = labels[0] if self.lang == 'ko' else labels[1]
        pending = {
            'tool': tool if tool in TOOL_BY_NAME else 'unknown_tool',
            'label': label,
            'status': status,
            'detail': detail,
        }
        if target:
            pending['target'] = target
        if summary:
            pending['summary'] = summary
        if partial:
            pending['_partial'] = True
        self._pending_step = pending

    def _finalize_step(self, started_ns: int):
        pending = self._pending_step
        self._pending_step = None
        if pending is None:
            pending = {
                'tool': 'unknown_tool',
                'label': '알 수 없는 도구' if self.lang == 'ko' else 'Unknown tool',
                'status': 'error',
                'detail': 'unavailable',
            }
        elapsed_ms = (time.monotonic_ns() - started_ns) // 1_000_000
        duration_ms = int(min(120_000, max(0, elapsed_ms)))
        partial = bool(pending.pop('_partial', False))
        row = {
            'tool': pending['tool'],
            'label': pending['label'],
            'status': pending['status'] if pending['status'] in ('done', 'running', 'error') else 'error',
            'detail': pending['detail'],
        }
        if pending.get('summary'):
            row['summary'] = pending['summary']
        if pending.get('target'):
            row['target'] = pending['target']
        row['duration_ms'] = duration_ms
        if partial:
            row['partial'] = True
        self.steps.append(row)
        return row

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

    def _fit_list(self, base: dict, list_key: str, items: list[dict], *,
                  offset: int | None = None, has_more: bool = False):
        """Fit the largest list prefix under the current result budget."""
        budget = self._result_budget()
        total = len(items)

        def build(n: int) -> dict:
            more = bool(has_more or n < total)
            data = dict(base)
            data[list_key] = items[:n]
            if 'count' in data:
                data['count'] = n
            if 'has_more' in data:
                data['has_more'] = more
            if 'next_offset' in data and offset is not None:
                data['next_offset'] = offset + n if more else None
            if 'truncated' in data:
                data['truncated'] = bool(base.get('truncated')) or more
            if 'partial' in data:
                data['partial'] = bool(base.get('partial')) or more
            return data

        lo, hi, best = 0, total, None
        while lo <= hi:
            mid = (lo + hi) // 2
            candidate = build(mid)
            if _encoded_bytes(candidate) <= budget:
                best = (mid, candidate)
                lo = mid + 1
            else:
                hi = mid - 1
        if best is None:
            return None, True
        n, data = best
        if total > 0 and n == 0:
            return None, True
        while n < total:
            candidate = build(n + 1)
            if _encoded_bytes(candidate) <= budget:
                n += 1
                data = candidate
            else:
                break
        return data, n < total

    def _fit_body(self, base: dict, body: str, max_chars: int = MAX_BODY_CHARS):
        budget = self._result_budget()
        full = body or ''
        upper = min(len(full), max_chars)
        too_long = len(full) > max_chars

        def build(n: int) -> dict:
            data = dict(base)
            data['body'] = full[:n]
            data['truncated'] = bool(too_long or n < len(full))
            return data

        if not full:
            data = build(0)
            if _encoded_bytes(data) <= budget:
                return data, False
            return None, True
        lo, hi, best = 1, upper, None
        while lo <= hi:
            mid = (lo + hi) // 2
            candidate = build(mid)
            if _encoded_bytes(candidate) <= budget:
                best = (mid, candidate)
                lo = mid + 1
            else:
                hi = mid - 1
        if best is None:
            return None, True
        n, data = best
        truncated = bool(too_long or n < len(full))
        return data, truncated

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
        started_ns = time.monotonic_ns()
        self._pending_step = None
        self._live_read_note_id = None
        aborted = False
        live_id = None
        try:
            self._progress_checkpoint()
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
                if req not in args and not (name == 'create_collection_item' and req == 'create_document'):
                    self._record_step(name, 'error', 'invalid_arguments')
                    return self._charge({'error': 'invalid_arguments'}, reserve=reserve)

            self._progress_checkpoint()
            live_id = self._live_start(name)
            started_ns = time.monotonic_ns()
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
                self._progress_checkpoint()
            finally:
                self._reserve = 0
            if isinstance(result, dict) and 'error' in result:
                if self._pending_step is None or self._pending_step.get('status') != 'error':
                    self._record_step(name, 'error', str(result['error']))
            payload = self._charge(result, reserve=reserve)
            try:
                parsed = json.loads(payload) if payload else None
            except ValueError:
                parsed = None
            if isinstance(parsed, dict) and parsed.get('error') == 'result_too_large':
                if self._pending_step is None or self._pending_step.get('status') != 'error':
                    self._record_step(name, 'error', 'result_too_large')
            elif isinstance(parsed, dict) and parsed.get('truncated'):
                self.source_truncated = True
                if self._pending_step is not None:
                    self._pending_step['_partial'] = True
            return payload
        except BaseException:
            aborted = True
            raise
        finally:
            if not aborted or self._pending_step is not None:
                row = self._finalize_step(started_ns)
                if live_id is not None and not aborted and row is not None:
                    if (
                        row.get('tool') == 'read_note'
                        and row.get('target')
                        and self._live_read_note_id
                    ):
                        with db() as c:
                            still = self._current_bounds(c)
                        if self._live_read_note_id not in still:
                            raise HTTPException(403, 'Source access revoked')
                    self._progress_checkpoint()
                    self._live_end(live_id, row)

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
                collection_count = c.execute(
                    'SELECT count(*) AS cnt FROM collections WHERE workspace_id=%s',
                    (self.scope.principal.workspace_id,),
                ).fetchone()['cnt']
            count = len(allowed_ids)
            self._record_step(
                name, 'done',
                f'{count}개' if self.lang == 'ko' else f'{count} note(s)',
            )
            return {
                'workspace_id': str(ws['id']),
                'name': ws['name'],
                'role': ws['role'],
                'note_count': count,
                'collection_count': int(collection_count),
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
                           WHERE NOT n.deleted AND n.id=ANY(%s::uuid[])
                             AND normalize(lower(n.title), NFC) LIKE normalize(lower(%s), NFC)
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
                pid = str(r['parent_id']) if r['parent_id'] else None
                notes.append({
                    'id': nid,
                    'title': r['title'],
                    'rev': int(r['rev']),
                    'updated': r['updated'].isoformat() if hasattr(r['updated'], 'isoformat') else str(r['updated']),
                    'parent_id': pid if pid in allowed_set else None,
                    'notebook': r['notebook'] or '',
                })
            base = {
                'notes': notes,
                'count': len(notes),
                'has_more': has_more,
                'metadata_only': True,
                'truncated': False,
            }
            data, cut = self._fit_list(base, 'notes', notes, has_more=has_more)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned = data.get('notes') or []
            for note in returned:
                self.sources.add(note['id'])
            partial = bool(data.get('truncated') or data.get('has_more'))
            if partial:
                self.source_truncated = True
            count = len(returned)
            detail = (
                (f'{count}건' + ('+' if data.get('has_more') else '')) if self.lang == 'ko'
                else (f'{count} note(s)' + ('+' if data.get('has_more') else ''))
            )
            target = self._query_target(q) if q else None
            self._record_step(name, 'done', detail, target=target, partial=partial)
            return data

        if name == 'read_note':
            nid = _parse_uuid(args['note_id'])
            if self.scope_mode == 'note' and self.active_note_id == nid and self.active_draft_body is not None:
                with db() as c:
                    allowed_ids = self._current_bounds(c)
                if nid not in allowed_ids:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'note_unavailable'}
                title = self.active_title or ''
                rev = int(self.active_rev or 1)
                ideal_ref = self._peek_citation_index(nid, rev, '', None)
                base = {
                    'id': nid,
                    'title': title,
                    'rev': rev,
                    'unsaved_draft': True,
                    'body': '',
                    'truncated': False,
                    'citation': f'[{ideal_ref}]',
                }
                data, truncated = self._fit_body(base, self.active_draft_body)
                if data is None:
                    self._record_step(name, 'error', 'result_too_large')
                    return {'error': 'result_too_large'}
                snippet = (data['body'][:240] if data['body'] else title[:240])
                ref = self._add_citation(nid, title or nid, title or nid, '', snippet, rev)
                data['citation'] = f'[{ref}]'
                self.sources.add(nid)
                if truncated:
                    self.source_truncated = True
                detail = ('draft' if self.lang == 'en' else '초안') + ((' (truncated)' if self.lang == 'en' else ' (잘림)') if truncated else '')
                self._record_step(name, 'done', detail, partial=truncated)
                return data
            with db() as c:
                allowed_ids = self._current_bounds(c)
            if nid not in allowed_ids:
                self._record_step(name, 'error', 'unavailable')
                return {'error': 'note_unavailable'}
            self._progress_checkpoint()
            n = read_service.read_note(nid, allowed_ids)
            self._progress_checkpoint()
            with db() as c:
                still = self._current_bounds(c)
            if nid not in still:
                raise HTTPException(403, 'Source access revoked')
            title = n['title']
            rev = int(n['rev'])
            ideal_ref = self._peek_citation_index(nid, rev, '', None)
            base = {
                'id': nid,
                'title': title,
                'rev': rev,
                'body': '',
                'truncated': False,
                'citation': f'[{ideal_ref}]',
            }
            data, truncated = self._fit_body(base, n['body'] or '')
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            snippet = (data['body'][:240] if data['body'] else title[:240])
            ref = self._add_citation(nid, title, title, '', snippet, rev)
            data['citation'] = f'[{ref}]'
            self.sources.add(nid)
            self._live_read_note_id = nid
            if truncated:
                self.source_truncated = True
            detail = f'v{rev}' + ((' (truncated)' if self.lang == 'en' else ' (잘림)') if truncated else '')
            target = f"{title} (v{rev})"
            self._record_step(name, 'done', detail, target=target, partial=truncated)
            return data

        if name == 'search_notes':
            q = args['query']
            if not isinstance(q, str) or not q.strip() or len(q.strip()) > 240:
                raise ValueError('Invalid query')
            mode = args.get('mode') or 'hybrid'
            if mode not in ('hybrid', 'keyword'):
                raise ValueError('Invalid mode')
            query = q.strip()
            with db() as c:
                allowed_ids = self._current_bounds(c)
            empty_base = {
                'hits': [], 'mode': mode, 'semantic_available': True,
                'count': 0, 'has_more': False, 'truncated': False,
            }
            if not allowed_ids:
                self._record_step(name, 'done', '0', target=self._query_target(query))
                return empty_base
            self._progress_status('searching')
            self._progress_checkpoint()
            raw_hits = read_service.search_notes(
                query, mode, allowed_ids, expand=(self.scope_mode == 'workspace'),
            )
            self._progress_checkpoint()
            semantic_ok = bool(getattr(raw_hits, 'semantic_available', True))
            degraded = mode == 'hybrid' and not semantic_ok
            with db() as c:
                still = set(self._current_bounds(c))
            filtered = [h for h in raw_hits if str(h['id']) in still]
            more_hits = len(filtered) > 8
            candidates = []
            planned = {}
            next_ref = len(self.citations)
            for h in filtered[:8]:
                hid = str(h['id'])
                rev = int(h.get('revision') or 1)
                heading = h.get('heading') or h['title']
                anchor = h.get('anchor') or ''
                snippet = _clamp_str(h.get('snippet') or h.get('passage') or '', 480)
                passage_key = str(h.get('citation_id') or f"{anchor}:{h.get('start_line', '')}:{h.get('end_line', '')}:{h.get('content_hash', '')}")
                key = self._citation_key(hid, rev, anchor, passage_key)
                if key in self._cite_index:
                    ref = self._cite_index[key]
                elif key in planned:
                    ref = planned[key]
                else:
                    next_ref += 1
                    ref = next_ref
                    planned[key] = ref
                hit = {
                    'citation': f'[{ref}]',
                    'id': hid,
                    'title': h['title'],
                    'heading': heading,
                    'anchor': anchor,
                    'revision': rev,
                    'snippet': snippet,
                }
                citation = {
                    'id': hid,
                    'title': h['title'],
                    'heading': heading or h['title'],
                    'anchor': anchor or '',
                    'snippet': snippet,
                    'revision': rev,
                }
                candidates.append((hit, key, ref, citation))
            hits = [item[0] for item in candidates]
            base = {
                'hits': hits,
                'mode': mode,
                'semantic_available': semantic_ok,
                'count': len(hits),
                'has_more': False,
                'truncated': bool(more_hits),
            }
            data, cut = self._fit_list(base, 'hits', hits, has_more=more_hits)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned_hits = data.get('hits') or []
            for hit, key, ref, citation in candidates[:len(returned_hits)]:
                if key not in self._cite_index:
                    self._cite_index[key] = ref
                    self.citations.append(citation)
                self.sources.add(hit['id'])
            partial = bool(data.get('truncated') or degraded)
            if partial:
                self.source_truncated = True
            detail = (
                (f'결과 {len(returned_hits)}건' if self.lang == 'ko' else f'{len(returned_hits)} hit(s)')
            )
            if degraded:
                detail += ' (키워드 폴백)' if self.lang == 'ko' else ' (keyword fallback)'
            self._record_step(name, 'done', detail, target=self._query_target(query), partial=partial)
            return data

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
                more_edges = False
                for e in g['edges']:
                    src = str(e['source'])
                    dst = str(e['target'])
                    if src not in still or dst not in still:
                        continue
                    if src != nid and dst != nid:
                        continue
                    if len(edges) >= 20:
                        more_edges = True
                        break
                    edges.append({
                        'direction': 'out' if src == nid else 'in',
                        'kind': str(e.get('kind') or 'wikilink'),
                        'source_id': src,
                        'source_title': titles.get(src, ''),
                        'target_id': dst,
                        'target_title': titles.get(dst, ''),
                    })
                base = {'note_id': nid, 'edges': edges, 'partial': bool(more_edges)}
                data, cut = self._fit_list(base, 'edges', edges, has_more=more_edges)
                if data is None:
                    self._record_step(name, 'error', 'result_too_large')
                    return {'error': 'result_too_large'}
                returned = data.get('edges') or []
                self.sources.add(nid)
                for edge in returned:
                    self.sources.update((edge['source_id'], edge['target_id']))
                partial = bool(data.get('partial'))
                if partial:
                    self.source_truncated = True
                self._record_step(
                    name, 'done',
                    f'{len(returned)}건' if self.lang == 'ko' else f'{len(returned)} edge(s)',
                    partial=partial,
                )
                return data
            else:
                bl = read_service.backlinks(nid, allowed_ids)
                with db() as c:
                    still = set(self._current_bounds(c))
                out = []
                more_links = False
                planned = {}
                next_ref = len(self.citations)
                for item in bl:
                    bid = str(item['id'])
                    if bid not in still:
                        continue
                    if len(out) >= 12:
                        more_links = True
                        break
                    rev = int(item.get('revision') or 1)
                    anchor = item.get('anchor') or ''
                    ctx = _clamp_str(item.get('context') or '', 220)
                    kind = str(item.get('kind') or 'wikilink')
                    passage_key = f'backlink:{anchor}:{kind}:{ctx[:80]}'
                    key = self._citation_key(bid, rev, anchor, passage_key)
                    if key in self._cite_index:
                        ref = self._cite_index[key]
                    elif key in planned:
                        ref = planned[key]
                    else:
                        next_ref += 1
                        ref = next_ref
                        planned[key] = ref
                    citation = {
                        'id': bid,
                        'title': item['title'],
                        'heading': item['title'],
                        'anchor': anchor or '',
                        'snippet': ctx,
                        'revision': rev,
                    }
                    out.append((
                        {
                            'citation': f'[{ref}]',
                            'id': bid,
                            'title': item['title'],
                            'context': ctx,
                            'anchor': anchor,
                            'revision': rev,
                            'kind': kind,
                        },
                        key, ref, citation,
                    ))
                items = [entry[0] for entry in out]
                base = {'note_id': nid, 'backlinks': items, 'partial': bool(more_links)}
                data, cut = self._fit_list(base, 'backlinks', items, has_more=more_links)
                if data is None:
                    self._record_step(name, 'error', 'result_too_large')
                    return {'error': 'result_too_large'}
                returned_entries = data.get('backlinks') or []
                for entry, key, ref, citation in out[:len(returned_entries)]:
                    if key not in self._cite_index:
                        self._cite_index[key] = ref
                        self.citations.append(citation)
                    self.sources.add(entry['id'])
                self.sources.add(nid)
                partial = bool(data.get('partial'))
                if partial:
                    self.source_truncated = True
                self._record_step(
                    name, 'done',
                    f'{len(returned_entries)}건' if self.lang == 'ko' else f'{len(returned_entries)} link(s)',
                    partial=partial,
                )
                return data

        if name == 'list_collections':
            with db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                allowed_ids = self._current_bounds(c)
                rows = c.execute(
                    """SELECT d.id, d.name, d.description, d.icon, d.default_view_id,
                              d.views, d.fallback_view_kind, d.properties, d.rev, d.content_rev,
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
                       ORDER BY d.updated DESC, d.id LIMIT 30""",
                    (allowed_ids, allowed_ids, self.scope.principal.workspace_id),
                ).fetchall()
                collection_ids = [str(r['id']) for r in rows]
                collection_source_map = {}
                catalog = property_store.catalog_defs(c, self.scope.principal.workspace_id)
                if collection_ids:
                    linked = c.execute(
                        """SELECT DISTINCT r.collection_id, r.note_id
                           FROM collection_items r
                           JOIN notes n ON n.id=r.note_id AND n.workspace_id=r.workspace_id AND NOT n.deleted
                           WHERE r.workspace_id=%s AND r.collection_id=ANY(%s::uuid[])
                             AND r.note_id IS NOT NULL AND r.note_id=ANY(%s::uuid[])
                           ORDER BY r.collection_id, r.note_id""",
                        (self.scope.principal.workspace_id, collection_ids, allowed_ids),
                    ).fetchall()
                    for linked_row in linked:
                        collection_source_map.setdefault(str(linked_row['collection_id']), set()).add(str(linked_row['note_id']))
                prepared = []
                for r in rows:
                    copy = dict(r)
                    copy['properties'] = property_store.canonical_properties(
                        c, self.scope.principal.workspace_id,
                        copy['properties'] if isinstance(copy['properties'], list) else [], catalog)
                    _views, default_view_id, default_kind = rules.effective_views(copy)
                    prepared.append((r, copy, default_view_id, default_kind))
            collections = []
            for r, copy, default_view_id, default_kind in prepared:
                collections.append({
                    'id': str(r['id']),
                    'name': r['name'],
                    'description': _clamp_str(r['description'] or '', 300),
                    'icon': r['icon'] or '',
                    'item_count': int(r['item_count']),
                    'document_count': int(r['document_count']),
                    'default_view_id': default_view_id,
                    'default_view_kind': default_kind,
                    'rev': int(r['rev']),
                    'content_rev': int(r['content_rev']),
                })
            base = {'collections': collections, 'count': len(collections), 'truncated': False}
            data, cut = self._fit_list(base, 'collections', collections)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned = data.get('collections') or []
            for collection_item in returned:
                self.sources.update(collection_source_map.get(str(collection_item.get('id')), set()))
            count = len(returned)
            partial = bool(data.get('truncated'))
            if partial:
                self.source_truncated = True
            self._record_step(
                name, 'done',
                f'{count}개' if self.lang == 'ko' else f'{count} collection(s)',
                partial=partial,
            )
            return data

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
            staged_sources = set()
            chain_clipped = False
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
                        staged_sources.add(nid)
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
                    staged_sources.add(target_parent)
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
                        staged_sources.add(str(row['id']))
                        cursor = str(row['parent_id']) if row['parent_id'] else None
                    chain.reverse()
                    path_entries = chain
                    if len(chain) > 32:
                        path_entries = chain[-32:]
                        path_complete = False
                        chain_clipped = True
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
                    has_children = cid in witness
                    children.append({
                        'id': cid,
                        'title': row['title'],
                        'rev': int(row['rev']),
                        'icon': row['icon'] or '',
                        'has_children': has_children,
                    })
            base = {
                'parent': parent_obj,
                'path': path_entries,
                'path_complete': bool(path_complete),
                'next_offset': None,
                'truncated': bool(not path_complete or chain_clipped),
            }
            data, cut = self._fit_list(base, 'children', children, offset=offset, has_more=more)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned = data.get('children') or []
            self.sources.update(staged_sources)
            for child in returned:
                self.sources.add(child['id'])
                if child.get('has_children') and child['id'] in witness:
                    self.sources.add(witness[child['id']])
            partial = bool(data.get('truncated'))
            if partial:
                self.source_truncated = True
            self._record_step(
                name, 'done',
                f'{len(returned)}건' if self.lang == 'ko' else f'{len(returned)} page(s)',
                partial=partial,
            )
            return data

        if name == 'list_note_templates':
            offset = args.get('offset')
            if offset is None:
                offset = 0
            elif type(offset) is not int or offset < 0 or offset > 10000:
                raise ValueError('Invalid offset')
            limit = args.get('limit')
            if limit is None:
                limit = 20
            elif type(limit) is not int or limit < 1 or limit > MAX_LIST_LIMIT:
                raise ValueError('Invalid limit')
            from . import note_template_store
            with db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                self._current_bounds(c)
                result = note_template_store.list_templates(c, self.scope)
            # Re-check live workspace membership at result exposure.
            with db() as c:
                self._current_bounds(c)
            all_templates = result.get('templates') or []
            sliced = all_templates[offset:offset + limit]
            has_more = offset + len(sliced) < len(all_templates)
            base = {
                'templates': sliced,
                'count': len(sliced),
                'has_more': has_more,
                'next_offset': None,
                'truncated': False,
            }
            data, cut = self._fit_list(base, 'templates', sliced, offset=offset, has_more=has_more)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned = data.get('templates') or []
            partial = bool(data.get('truncated') or data.get('has_more'))
            if partial:
                self.source_truncated = True
            count = len(returned)
            self._record_step(
                name, 'done',
                f'{count}개' if self.lang == 'ko' else f'{count} item(s)',
                partial=partial,
            )
            return data

        if name == 'get_note_template':
            tid = _strict_uuid(args['template_id'])
            offset = args.get('offset')
            if offset is None:
                offset = 0
            elif type(offset) is not int or offset < 0 or offset > 262144:
                raise ValueError('Invalid offset')
            from . import note_template_store
            with db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                self._current_bounds(c)
                detail = note_template_store.get_template(c, self.scope, tid)
            # Re-check live workspace membership at result exposure.
            with db() as c:
                self._current_bounds(c)
            full_body = detail.get('body') or ''
            body_slice = full_body[offset:] if offset < len(full_body) else ''
            base = {
                'id': detail['id'],
                'rev': detail['rev'],
                'name': detail['name'],
                'description': detail['description'],
                'title_pattern': detail['title_pattern'],
                'icon': detail['icon'],
                'cover': detail['cover'],
                'properties': detail['properties'],
                'collection_ids': detail['collection_ids'],
                'issues': detail['issues'],
                'offset': offset,
                'next_offset': offset + MAX_BODY_CHARS + 1,
                'body': '',
                'truncated': False,
            }
            if _encoded_bytes(base) > self._result_budget():
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            data, truncated = self._fit_body(base, body_slice, max_chars=MAX_BODY_CHARS)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            consumed = len(data.get('body') or '')
            partial = bool(truncated or len(body_slice) > consumed)
            data['truncated'] = partial
            data['next_offset'] = offset + consumed if partial else None
            if partial:
                self.source_truncated = True
            detail_text = f"v{detail['rev']}" + (' (truncated)' if partial else '')
            self._record_step(name, 'done', detail_text, partial=partial)
            return data

        if name == 'get_collection_schema':
            cid = _strict_uuid(args['collection_id'])
            with db() as c:
                self._current_bounds(c)
                wid = self.scope.principal.workspace_id
                row = c.execute(
                    """SELECT id, workspace_id, name, description, icon, fallback_view_kind,
                              default_view_id, properties, views, rev, content_rev, updated
                       FROM collections WHERE id=%s AND workspace_id=%s""",
                    (cid, wid),
                ).fetchone()
                if not row:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'unavailable'}
                props = property_store.canonical_properties(
                    c, wid, row['properties'] if isinstance(row['properties'], list) else [],
                )
                stamp = _schema_stamp(row, props)
                views, default_view_id, kind = rules.effective_views(row)
            data = {
                'collection_id': cid,
                'name': row['name'],
                'description': row['description'],
                'icon': row['icon'],
                'default_view_id': default_view_id,
                'default_view_kind': kind,
                'views': views,
                'properties': props,
                'rev': int(row['rev']),
                'content_rev': int(row['content_rev']),
                'schema_stamp': stamp,
            }
            if _encoded_bytes(data) > self._result_budget():
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            self._record_step(
                name, 'done',
                f'{len(props)}개 속성' if self.lang == 'ko' else f'{len(props)} field(s)',
            )
            return data

        if name == 'query_collection_items':
            cid = _strict_uuid(args['collection_id'])
            term = args.get('q')
            if term is not None:
                if not isinstance(term, str) or not 1 <= len(term) <= 240:
                    raise ValueError('Invalid query')
                if '\x00' in term:
                    raise ValueError('Invalid query')
                try:
                    term.encode('utf-8')
                except UnicodeEncodeError:
                    raise ValueError('Invalid query') from None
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
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                allowed_ids = self._current_bounds(c)
                wid = self.scope.principal.workspace_id
                drow = c.execute(
                    """SELECT id, workspace_id, name, description, icon, fallback_view_kind,
                              default_view_id, properties, views, rev, content_rev, updated
                       FROM collections WHERE id=%s AND workspace_id=%s""",
                    (cid, wid),
                ).fetchone()
                if not drow:
                    self._record_step(name, 'error', 'unavailable')
                    return {'error': 'unavailable'}
                props = property_store.canonical_properties(
                    c, wid, drow['properties'] if isinstance(drow['properties'], list) else [],
                )
                dcopy = dict(drow)
                dcopy['properties'] = props
                stamp = _schema_stamp(dcopy, props)
                result = collection_store.run_collection_query(
                    c, self.scope, dcopy,
                    q=term, filters=filters, sorts=sorts, group_by=group_by,
                    limit=limit, offset=offset, lang=self.lang,
                    allowed_note_ids=allowed_ids, collect_sources=True,
                )
            self.sources.update(result.get('source_note_ids') or [])
            rows = result['items']
            more = result['has_more']
            if more and offset + len(rows) > 10000:
                self._record_step(name, 'error', 'limit_exceeded')
                return {'error': 'limit_exceeded'}
            props = result['properties']
            linked_sources = []
            items = []
            for row in rows:
                if row.get('note_id'):
                    linked_sources.append(str(row['note_id']))
                items.append({
                    'item_id': str(row['id']),
                    'title': row['title'],
                    'icon': row['icon'],
                    'cover': row['cover'],
                    'values': rules.visible_values(row['values'], props),
                    'position': int(row.get('visible_position') if row.get('visible_position') is not None else row['position']),
                    'rev': int(row['rev']),
                    'item_stamp': _item_stamp(row, props),
                })
            self.sources.update(linked_sources)
            base = {
                'collection_id': cid,
                'schema_stamp': stamp,
                'rev': int(drow['rev']),
                'content_rev': int(drow['content_rev']),
                'item_count': result['item_count'],
                'document_count': result['document_count'],
                'matched_count': result['matched_count'],
                'group_totals': result['group_totals'],
                'next_offset': None,
                'truncated': bool(more),
            }
            data, cut = self._fit_list(base, 'items', items, offset=offset, has_more=more)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            partial = bool(data.get('truncated'))
            if partial:
                self.source_truncated = True
            self._record_step(
                name, 'done',
                f"{len(data.get('items') or [])}건" if self.lang == 'ko' else f"{len(data.get('items') or [])} item(s)",
                partial=partial,
            )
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
                if any(k.startswith('_') for k in args):
                    self._record_step(name, 'error', 'invalid_arguments')
                    return {'error': 'invalid_arguments'}
                if name == 'create_page_from_template':
                    from datetime import datetime, timezone
                    args = dict(args)
                    args['_render_instant'] = datetime.now(timezone.utc).strftime(
                        '%Y-%m-%dT%H:%M:%S.%fZ'
                    )
                new_entity_id = str(uuid4()) if name in (
                    'create_page', 'create_collection', 'create_collection_item',
                    'create_note_template', 'create_page_from_template',
                ) else None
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
            self._record_step(name, 'done', '검토 대기' if self.lang == 'ko' else 'awaiting review')
            return {'status': 'requires_review'}

        if name == 'extract_tasks':
            target_id = args.get('note_id')
            if target_id is not None:
                target_id = _parse_uuid(target_id)
            if self.scope_mode == 'note':
                if not self.active_note_id:
                    base = {'tasks': [], 'scanned_notes': 0, 'partial': False, 'truncated': False}
                    self._record_step(
                        name, 'done',
                        '0건' if self.lang == 'ko' else '0 task(s)',
                    )
                    return base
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
            scan_partial = target_id is None and len(allowed_ids) > 30
            hit_limit = False
            for r in scan_rows:
                rid = str(r['id'])
                items, body_partial = _extract_tasks(r['body'])
                if body_partial:
                    scan_partial = True
                for item in items:
                    if len(tasks) >= 40:
                        hit_limit = True
                        break
                    tasks.append({'note_id': rid, 'note_title': r['title'], 'text': item['text'], 'done': item['done']})
                if hit_limit:
                    break
            initial_partial = bool(scan_partial or hit_limit)
            base = {
                'tasks': tasks,
                'scanned_notes': len(scan_rows),
                'partial': initial_partial,
                'truncated': initial_partial,
            }
            data, cut = self._fit_list(base, 'tasks', tasks)
            if data is None:
                self._record_step(name, 'error', 'result_too_large')
                return {'error': 'result_too_large'}
            returned = data.get('tasks') or []
            for task in returned:
                self.sources.add(str(task['note_id']))
            if target_id is not None:
                self.sources.add(target_id)
            partial = bool(data.get('partial'))
            if partial:
                self.source_truncated = True
            self._record_step(
                name, 'done',
                f'{len(returned)}건' if self.lang == 'ko' else f'{len(returned)} task(s)',
                partial=partial,
            )
            return data

        raise ValueError('Unknown tool')
