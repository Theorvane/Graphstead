"""Pure command parsing and deterministic page plans for note templates.

No SQL, storage, FastAPI or wall clock belong in this module. HTTP and agent
adapters supply parsed JSON values, global definitions, revisions and the one
aware operation instant.
"""
import hashlib
import json

from ..domain import note_template_rules as rules
from ..domain.note_template_rules import NoteTemplateError

FIELD_KEYS = (
    'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
    'properties', 'collection_ids',
)
_FIELD_SET = frozenset(FIELD_KEYS)

MAX_SAFE_INT = rules.MAX_SAFE_INT


def canonical_request_id(value):
    return rules.canonical_uuid(value, code='template_invalid')


def _require_dict(body):
    if not isinstance(body, dict):
        raise NoteTemplateError('template_invalid')


def _reject_unknown(body, allowed):
    if set(body.keys()) - set(allowed):
        raise NoteTemplateError('template_invalid')


def _request_id(body):
    if 'request_id' not in body:
        raise NoteTemplateError('template_invalid')
    return canonical_request_id(body['request_id'])


def fingerprint(method, path, target, body) -> bytes:
    """Stable SHA-256 over normalized method/path/target and canonical JSON."""
    if not isinstance(body, dict):
        raise NoteTemplateError('template_invalid')
    cleaned = {k: v for k, v in body.items() if k != 'request_id'}
    payload = {
        'method': str(method),
        'path': str(path),
        'target': str(target or ''),
        'body': cleaned,
    }
    try:
        raw = json.dumps(
            payload, sort_keys=True, ensure_ascii=False, separators=(',', ':'),
            allow_nan=False,
        ).encode('utf-8')
    except (ValueError, TypeError, UnicodeError, OverflowError):
        raise NoteTemplateError('template_invalid') from None
    return hashlib.sha256(raw).digest()


def _full_fields_shape(body):
    for key in FIELD_KEYS:
        if key not in body:
            raise NoteTemplateError('template_invalid')
    return rules.validate_fields_shape({key: body[key] for key in FIELD_KEYS})


def parse_create_shape(body) -> dict:
    """Validate create shape without resolving property definitions."""
    _require_dict(body)
    allowed = _FIELD_SET | {'request_id'}
    _reject_unknown(body, allowed)
    request_id = _request_id(body)
    fields_raw = {k: v for k, v in body.items() if k != 'request_id'}
    fields = rules.validate_fields_shape(fields_raw)
    return {'operation': 'create', 'request_id': request_id, 'fields': fields}


def parse_create(body, definitions) -> dict:
    command = parse_create_shape(body)
    command['fields']['properties'] = rules.validate_property_values(
        command['fields']['properties'], definitions,
    )
    return command


def parse_update_shape(body) -> dict:
    """Validate update shape without resolving property definitions."""
    _require_dict(body)
    allowed = _FIELD_SET | {'request_id', 'expected_rev', 'remove_unavailable'}
    _reject_unknown(body, allowed)
    for key in ('request_id', 'expected_rev'):
        if key not in body:
            raise NoteTemplateError('template_invalid')
    request_id = canonical_request_id(body['request_id'])
    expected_rev = rules.strict_rev(body['expected_rev'], 'expected_rev')
    remove_unavailable = body.get('remove_unavailable', False)
    if type(remove_unavailable) is not bool:
        raise NoteTemplateError('template_invalid')
    fields = _full_fields_shape(body)
    return {
        'operation': 'update',
        'request_id': request_id,
        'expected_rev': expected_rev,
        'remove_unavailable': remove_unavailable,
        'fields': fields,
    }


def parse_update(body, definitions) -> dict:
    command = parse_update_shape(body)
    command['fields']['properties'] = rules.validate_property_values(
        command['fields']['properties'], definitions,
    )
    return command


def parse_delete(body) -> dict:
    _require_dict(body)
    _reject_unknown(body, ('expected_rev', 'request_id'))
    if 'expected_rev' not in body or 'request_id' not in body:
        raise NoteTemplateError('template_invalid')
    return {
        'operation': 'delete',
        'request_id': canonical_request_id(body['request_id']),
        'expected_rev': rules.strict_rev(body['expected_rev'], 'expected_rev'),
    }


def parse_duplicate(body) -> dict:
    _require_dict(body)
    _reject_unknown(body, ('expected_rev', 'request_id', 'name'))
    for key in ('expected_rev', 'request_id', 'name'):
        if key not in body:
            raise NoteTemplateError('template_invalid')
    if body['name'] is None:
        raise NoteTemplateError('template_invalid')
    return {
        'operation': 'duplicate',
        'request_id': canonical_request_id(body['request_id']),
        'expected_rev': rules.strict_rev(body['expected_rev'], 'expected_rev'),
        'name': rules.validate_name(body['name']),
    }


def parse_apply(body) -> dict:
    _require_dict(body)
    _reject_unknown(body, ('expected_rev', 'request_id', 'parent_id', 'title', 'timezone'))
    if 'expected_rev' not in body or 'request_id' not in body:
        raise NoteTemplateError('template_invalid')
    expected_rev = rules.strict_rev(body['expected_rev'], 'expected_rev')
    request_id = canonical_request_id(body['request_id'])
    parent_id = body.get('parent_id')
    if parent_id is not None:
        parent_id = rules.canonical_uuid(parent_id)
    title = body.get('title', '')
    if title is None:
        raise NoteTemplateError('template_invalid')
    title = rules.validate_title_input(title)
    timezone = body.get('timezone', rules.DEFAULT_TIMEZONE)
    if timezone is None:
        raise NoteTemplateError('template_timezone_invalid')
    timezone = rules.validate_timezone(timezone)
    return {
        'operation': 'apply',
        'request_id': request_id,
        'expected_rev': expected_rev,
        'parent_id': parent_id,
        'title': title,
        'timezone': timezone,
    }


def property_cells_to_map(cells, definitions):
    """Translate the agent's closed property-cell list to the canonical map."""
    if cells is None:
        return {}
    if not isinstance(cells, list) or len(cells) > rules.MAX_PROPERTIES:
        raise NoteTemplateError('template_property_invalid')
    values = {}
    for cell in cells:
        if not isinstance(cell, dict) or set(cell.keys()) != {'id', 'value'}:
            raise NoteTemplateError('template_property_invalid')
        pid = cell.get('id')
        if type(pid) is not str or pid in values:
            raise NoteTemplateError('template_property_invalid')
        values[pid] = cell.get('value')
    return rules.validate_property_values(values, definitions)


def build_apply_plan(
    fields,
    definitions,
    *,
    template_id,
    template_rev,
    property_definitions_snapshot,
    collection_snapshots,
    parent_id,
    parent_path,
    title,
    timezone,
    instant,
    note_id,
    request_id=None,
    fingerprint_bytes=None,
):
    """Assemble a deterministic apply plan from resolved, supplied inputs."""
    if not isinstance(instant, object) or not hasattr(instant, 'tzinfo'):
        raise NoteTemplateError('template_invalid')
    page = rules.page_from_template(
        fields, title=title, timezone=timezone, instant=instant, definitions=definitions,
    )
    return {
        'note_id': note_id,
        'template_id': template_id,
        'template_rev': template_rev,
        'template_fields': {
            key: fields.get(key) for key in FIELD_KEYS
        },
        'definitions': property_definitions_snapshot,
        'collections': collection_snapshots,
        'parent_id': parent_id,
        'parent_path': parent_path,
        'title_input': title,
        'timezone': timezone,
        'instant': instant,
        'request_id': request_id,
        'fingerprint': fingerprint_bytes,
        'rendered_title': page['title'],
        'body': page['body'],
        'icon': page['icon'],
        'cover': page['cover'],
        'properties': page['properties'],
    }
