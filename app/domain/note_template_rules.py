"""Pure workspace note-template validation, title rendering and property issues.

No SQL, storage, FastAPI or request globals belong in this module. Time is
always supplied by the caller as an aware instant and timezone name.
"""
import json
import math
import re
import unicodedata
import uuid
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from . import collection_rules as collection_value_rules
from . import cover_rules
from .titles import title_ok

MAX_NAME = 100
MAX_DESCRIPTION = 500
MAX_TITLE_PATTERN = 512
MAX_ICON = 16
MAX_BODY_BYTES = 262144
MAX_PROPERTIES = collection_value_rules.MAX_PROPERTIES
MAX_PROPERTIES_BYTES = 65536
MAX_COLLECTIONS = 20
MAX_TITLE = 180
MAX_SAFE_INT = 9007199254740991
MAX_TIMEZONE = 64
DEFAULT_TIMEZONE = 'UTC'
DEFAULT_TITLE = 'Untitled'

STATUS_BY_CODE = {
    'template_invalid': 400,
    'template_pattern_invalid': 400,
    'template_timezone_invalid': 400,
    'template_photo_unsupported': 400,
    'template_property_invalid': 400,
    'template_too_large': 413,
    'template_title_invalid': 422,
    'template_forbidden': 403,
    'template_not_found': 404,
    'template_parent_unavailable': 404,
    'template_collection_unavailable': 404,
    'template_changed': 409,
    'template_dependencies_changed': 409,
    'template_limit': 409,
    'template_request_reused': 409,
    'template_rate_limited': 429,
    'template_unavailable': 503,
}

_UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')

_TOKEN_NAMES = frozenset({'date', 'time', 'title'})

_FIELD_KEYS = frozenset({
    'name', 'description', 'title_pattern', 'body', 'icon', 'cover',
    'properties', 'collection_ids',
})


class NoteTemplateError(ValueError):
    """Closed validation/conflict code with its HTTP status mapping."""

    def __init__(self, code: str, detail: str | None = None):
        if code not in STATUS_BY_CODE:
            code = 'template_unavailable'
        self.code = code
        self.status = STATUS_BY_CODE[code]
        super().__init__(detail or code)


def canonical_uuid(value, *, code='template_invalid'):
    if type(value) is not str or not _UUID_RE.fullmatch(value):
        raise NoteTemplateError(code)
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        raise NoteTemplateError(code) from None
    if str(parsed) != value:
        raise NoteTemplateError(code)
    return value


def strict_rev(value, label='expected_rev'):
    if type(value) is not int or value < 1 or value > MAX_SAFE_INT:
        raise NoteTemplateError('template_invalid', f'Invalid {label}')
    return value


def _check_unicode(value: str):
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise NoteTemplateError('template_invalid') from None
    if '\x00' in value:
        raise NoteTemplateError('template_invalid')


def _is_control(ch: str) -> bool:
    return unicodedata.category(ch) in ('Cc', 'Cf')


def _single_line(value: str, *, maximum: int, code='template_invalid', allow_tab=False):
    for ch in value:
        if ch == '\t' and allow_tab:
            continue
        if _is_control(ch) or ch in '\r\n':
            raise NoteTemplateError(code)


def validate_name(value):
    if type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    name = unicodedata.normalize('NFC', value).strip()
    if not 1 <= len(name) <= MAX_NAME:
        raise NoteTemplateError('template_invalid')
    _single_line(name, maximum=MAX_NAME)
    return name


def validate_description(value):
    if type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    if len(value) > MAX_DESCRIPTION:
        raise NoteTemplateError('template_invalid')
    for ch in value:
        if ch in '\n\r\t':
            continue
        if _is_control(ch):
            raise NoteTemplateError('template_invalid')
    return value


def validate_icon(value):
    if value is None or type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    if len(value) > MAX_ICON:
        raise NoteTemplateError('template_invalid')
    try:
        clean = collection_value_rules.strict_icon(value, 'icon')
    except ValueError:
        raise NoteTemplateError('template_invalid') from None
    for ch in clean:
        if _is_control(ch):
            raise NoteTemplateError('template_invalid')
    return clean


def validate_template_cover(value):
    if value is None or type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    if cover_rules.is_cover_handle(value):
        raise NoteTemplateError('template_photo_unsupported')
    try:
        clean = cover_rules.strict_cover(value)
    except ValueError:
        raise NoteTemplateError('template_invalid') from None
    if clean and not cover_rules.is_preset(clean):
        raise NoteTemplateError('template_invalid')
    return clean


def validate_body(value):
    if type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    if '\x00' in value:
        raise NoteTemplateError('template_invalid')
    for ch in value:
        if ch in '\t\n\r':
            continue
        if unicodedata.category(ch) == 'Cc':
            raise NoteTemplateError('template_invalid')
    if len(value.encode('utf-8')) > MAX_BODY_BYTES:
        raise NoteTemplateError('template_too_large')
    return value


def validate_timezone(value):
    if value is None:
        return DEFAULT_TIMEZONE
    if type(value) is not str or not value or len(value) > MAX_TIMEZONE:
        raise NoteTemplateError('template_timezone_invalid')
    _check_unicode(value)
    if any(ch.isspace() or _is_control(ch) for ch in value):
        raise NoteTemplateError('template_timezone_invalid')
    try:
        ZoneInfo(value)
    except (ZoneInfoNotFoundError, ValueError, KeyError):
        raise NoteTemplateError('template_timezone_invalid') from None
    return value


def validate_title_input(value):
    if value is None:
        return ''
    if type(value) is not str:
        raise NoteTemplateError('template_title_invalid')
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise NoteTemplateError('template_title_invalid') from None
    if '\x00' in value or len(value) > MAX_TITLE:
        raise NoteTemplateError('template_title_invalid')
    if any(_is_control(ch) for ch in value):
        raise NoteTemplateError('template_title_invalid')
    return value


def _check_date_instant(instant) -> datetime:
    if not isinstance(instant, datetime) or instant.tzinfo is None:
        raise NoteTemplateError('template_invalid')
    return instant.astimezone(timezone.utc)


def _scan_pattern(pattern: str):
    """Single left-to-right scanner; returns tuples of ('literal', s) or token names."""
    segments = []
    literal = []
    i = 0
    length = len(pattern)

    def flush():
        if literal:
            segments.append(('literal', ''.join(literal)))
            literal.clear()

    while i < length:
        if pattern.startswith('{{{{', i):
            literal.append('{{')
            i += 4
            continue
        if pattern.startswith('}}}}', i):
            literal.append('}}')
            i += 4
            continue
        if pattern.startswith('{{', i):
            end = pattern.find('}}', i + 2)
            if end < 0:
                raise NoteTemplateError('template_pattern_invalid')
            token = pattern[i + 2:end]
            if token not in _TOKEN_NAMES:
                raise NoteTemplateError('template_pattern_invalid')
            flush()
            segments.append(('token', token))
            i = end + 2
            continue
        if pattern.startswith('}}', i):
            raise NoteTemplateError('template_pattern_invalid')
        literal.append(pattern[i])
        i += 1
    flush()
    return segments


def validate_title_pattern(value):
    if type(value) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(value)
    if len(value) > MAX_TITLE_PATTERN:
        raise NoteTemplateError('template_invalid')
    for ch in value:
        if _is_control(ch) or ch in '\r\n':
            raise NoteTemplateError('template_invalid')
    segments = _scan_pattern(value)
    # Static/sample validation at save time catches invalid fixed paths or
    # lengths before any page can be created from the template.
    try:
        sample = _render_segments(segments, 'Title', '2000-01-01', '00:00')
        title_ok(sample if sample.strip() else DEFAULT_TITLE)
    except ValueError:
        raise NoteTemplateError('template_pattern_invalid') from None
    return value


def escape_title_literal(title):
    if type(title) is not str:
        return ''
    _check_unicode(title)
    out = []
    i = 0
    while i < len(title):
        if title.startswith('{{', i):
            out.append('{{{{')
            i += 2
        elif title.startswith('}}', i):
            out.append('}}}}')
            i += 2
        else:
            out.append(title[i])
            i += 1
    return ''.join(out)


def _render_segments(segments, title_value: str, date_value: str, time_value: str) -> str:
    parts = []
    for kind, payload in segments:
        if kind == 'literal':
            parts.append(payload)
        elif payload == 'date':
            parts.append(date_value)
        elif payload == 'time':
            parts.append(time_value)
        else:
            parts.append(title_value)
    return ''.join(parts)


def render_title(pattern, title, *, instant, timezone):
    """Render a validated pattern once; replacement text is opaque data."""
    if type(pattern) is not str:
        raise NoteTemplateError('template_invalid')
    _check_unicode(pattern)
    segments = _scan_pattern(pattern)
    tz_name = validate_timezone(timezone)
    aware = _check_date_instant(instant)
    local = aware.astimezone(ZoneInfo(tz_name))
    date_value = f'{local.year:04d}-{local.month:02d}-{local.day:02d}'
    time_value = f'{local.hour:02d}:{local.minute:02d}'
    raw_title = validate_title_input(title)
    title_value = raw_title.strip() or DEFAULT_TITLE
    expanded = _render_segments(segments, title_value, date_value, time_value)
    if not expanded.strip():
        expanded = DEFAULT_TITLE
    try:
        return title_ok(expanded)
    except ValueError:
        raise NoteTemplateError('template_title_invalid') from None


def validate_property_values(values, definitions):
    """Strict global-property map validation; false/0 are preserved."""
    if not isinstance(values, dict):
        raise NoteTemplateError('template_property_invalid')
    if len(values) > MAX_PROPERTIES:
        raise NoteTemplateError('template_property_invalid')
    defs = {}
    for item in definitions or []:
        if isinstance(item, dict) and isinstance(item.get('id'), str):
            defs[item['id']] = item
    clean = {}
    for key in sorted(values.keys()):
        value = values[key]
        if type(key) is not str or not defs.get(key):
            raise NoteTemplateError('template_property_invalid')
        if value is None:
            raise NoteTemplateError('template_property_invalid')
        definition = defs[key]
        try:
            clean[key] = collection_value_rules.validate_cell_value(definition, value)
        except ValueError:
            raise NoteTemplateError('template_property_invalid') from None
    try:
        encoded = json.dumps(clean, ensure_ascii=False)
    except (TypeError, ValueError):
        raise NoteTemplateError('template_property_invalid') from None
    if len(encoded.encode('utf-8')) > MAX_PROPERTIES_BYTES:
        raise NoteTemplateError('template_property_invalid')
    return clean


def property_values_valid(values, definitions) -> bool:
    """Detail assessment for already-stored template defaults."""
    try:
        validate_property_values(values, definitions)
    except NoteTemplateError:
        return False
    return True


def validate_collection_ids(value):
    if not isinstance(value, list):
        raise NoteTemplateError('template_invalid')
    if len(value) > MAX_COLLECTIONS:
        raise NoteTemplateError('template_invalid')
    ids = []
    seen = set()
    for item in value:
        cid = canonical_uuid(item)
        if cid in seen:
            raise NoteTemplateError('template_invalid')
        seen.add(cid)
        ids.append(cid)
    ids.sort()
    return ids


def validate_fields_shape(data) -> dict:
    """Validate and canonicalize fields that do not depend on property definitions."""
    if not isinstance(data, dict):
        raise NoteTemplateError('template_invalid')
    if set(data.keys()) - _FIELD_KEYS:
        raise NoteTemplateError('template_invalid')
    if 'name' not in data:
        raise NoteTemplateError('template_invalid')
    for key in ('name', 'description', 'title_pattern', 'body', 'icon',
                'cover', 'properties', 'collection_ids'):
        if key in data and data[key] is None:
            raise NoteTemplateError('template_invalid')
    name = validate_name(data.get('name'))
    description = validate_description(data.get('description', ''))
    title_pattern = validate_title_pattern(data.get('title_pattern', ''))
    body = validate_body(data.get('body', ''))
    icon = validate_icon(data.get('icon', ''))
    cover = validate_template_cover(data.get('cover', ''))
    properties = data.get('properties', {})
    if not isinstance(properties, dict) or len(properties) > MAX_PROPERTIES:
        raise NoteTemplateError('template_property_invalid')
    for key, value in properties.items():
        if type(key) is not str or value is None:
            raise NoteTemplateError('template_property_invalid')
    collection_ids = validate_collection_ids(data.get('collection_ids', []))
    return {
        'name': name,
        'description': description,
        'title_pattern': title_pattern,
        'body': body,
        'icon': icon,
        'cover': cover,
        'properties': properties,
        'collection_ids': collection_ids,
    }


def validate_fields(data, definitions) -> dict:
    """Validate and canonicalize the eight persisted template fields."""
    shape = validate_fields_shape(data)
    shape['properties'] = validate_property_values(shape['properties'], definitions)
    return shape


def page_from_template(fields, *, title, timezone, instant, definitions):
    """Pure deterministic page content expanded from stored template fields."""
    if not isinstance(fields, dict):
        raise NoteTemplateError('template_invalid')
    try:
        body = validate_body(fields.get('body', ''))
        icon = validate_icon(fields.get('icon', ''))
        cover = validate_template_cover(fields.get('cover', ''))
        properties = validate_property_values(fields.get('properties', {}), definitions)
    except NoteTemplateError:
        raise NoteTemplateError('template_dependencies_changed') from None
    pattern = fields.get('title_pattern', '')
    try:
        if type(pattern) is not str:
            raise NoteTemplateError('template_pattern_invalid')
        _check_unicode(pattern)
        _scan_pattern(pattern)
    except NoteTemplateError:
        raise NoteTemplateError('template_dependencies_changed') from None
    rendered = render_title(pattern, title, instant=instant, timezone=timezone)
    return {
        'title': rendered,
        'body': body,
        'icon': icon,
        'cover': cover,
        'properties': properties,
    }


def apply_plan_snapshot(plan: dict) -> dict:
    """Comparable subset of a plan across the upload window."""
    return {
        'template_id': plan.get('template_id'),
        'template_rev': plan.get('template_rev'),
        'template_fields': plan.get('template_fields'),
        'definitions': plan.get('definitions'),
        'collections': plan.get('collections'),
        'parent_id': plan.get('parent_id'),
        'parent_path': plan.get('parent_path'),
        'title_input': plan.get('title_input'),
        'timezone': plan.get('timezone'),
        'rendered_title': plan.get('rendered_title'),
        'body': plan.get('body'),
        'icon': plan.get('icon'),
        'cover': plan.get('cover'),
        'properties': plan.get('properties'),
    }
