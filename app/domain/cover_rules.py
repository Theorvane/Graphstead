"""Pure cover-value rules shared by the API, collection writers and agents.

Stored covers are either empty, one of the eleven historical presets, or an
opaque reference to an immutable cover asset: ``cover:<32 lowercase hex>``.
Historical values outside this grammar may exist in older databases; they are
only tolerated for comparison and trusted round-trip copies, never as new
assignments.
"""
import re
import unicodedata
import uuid
from urllib.parse import urlsplit

COVER_HANDLE_PREFIX = 'cover:'
COVER_ASSET_HEX_LENGTH = 32
COVER_HANDLE_LENGTH = len(COVER_HANDLE_PREFIX) + COVER_ASSET_HEX_LENGTH
MAX_COVER_LENGTH = 64

COVER_PRESETS = (
    'gradient-slate',
    'gradient-dawn',
    'gradient-ocean',
    'gradient-forest',
    'gradient-lavender',
    'gradient-mist',
    'gradient-aurora',
    'solid-sand',
    'solid-blue',
    'solid-moss',
    'solid-plum',
)
COVER_PRESET_SET = frozenset(COVER_PRESETS)

_HANDLE_RE = re.compile(r'cover:[0-9a-f]{32}', re.ASCII)
_ASSET_HEX_RE = re.compile(r'[0-9a-f]{32}', re.ASCII)


def _has_disallowed_chars(value: str) -> bool:
    return '\x00' in value or any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value)


def is_cover_handle(value) -> bool:
    """True only for an exact, canonical ``cover:<32 hex>`` handle."""
    return (
        type(value) is str
        and len(value) == COVER_HANDLE_LENGTH
        and _HANDLE_RE.fullmatch(value) is not None
    )


def asset_hex_from_handle(value) -> str:
    if not is_cover_handle(value):
        raise ValueError('Invalid cover')
    return value[len(COVER_HANDLE_PREFIX):]


def asset_uuid_from_handle(value) -> str:
    return str(uuid.UUID(hex=asset_hex_from_handle(value)))


def handle_from_asset_id(asset_id) -> str:
    try:
        parsed = uuid.UUID(str(asset_id))
    except (ValueError, TypeError, AttributeError):
        raise ValueError('Invalid cover asset id') from None
    return COVER_HANDLE_PREFIX + parsed.hex


def is_preset(value) -> bool:
    return type(value) is str and value in COVER_PRESET_SET


def normalize_note_cover(value):
    """Legacy-compatible normalization for round-trip copies (not new writes)."""
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > MAX_COVER_LENGTH or '\x00' in value:
        raise ValueError('Invalid cover')
    return value


def legacy_cover_value(value):
    """Validation for ``expected_cover`` comparisons: exact old values allowed."""
    if value is None:
        raise ValueError('Invalid cover')
    if not isinstance(value, str) or len(value) > MAX_COVER_LENGTH or '\x00' in value:
        raise ValueError('Invalid cover')
    return value


def strict_cover(value):
    """Validate a NEW cover assignment.

    Empty clears; only exact presets and canonical opaque handles are accepted.
    URLs, CSS, data URLs, whitespace, controls, suffixes and arbitrary legacy
    strings are rejected for new writes.
    """
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > MAX_COVER_LENGTH:
        raise ValueError('Invalid cover')
    if value == '':
        return ''
    if is_preset(value):
        return value
    if is_cover_handle(value):
        return value
    raise ValueError('Invalid cover')


def compare_cover(value, current) -> bool:
    """Compare an optional expected cover against the locked current value.

    Both sides are bounded legacy values. ``None``/omitted is handled by callers
    before reaching this helper.
    """
    return legacy_cover_value(value) == legacy_cover_value(current)


def is_valid_new_cover(value) -> bool:
    try:
        strict_cover(value)
    except ValueError:
        return False
    return True


# ---------------------------------------------------------------------------
# Pure provider constants, query normalization and safe-credit validation
# ---------------------------------------------------------------------------

PROVIDER_IDS = ('curated', 'commons', 'pexels', 'unsplash')
CATEGORIES = ('nature', 'architecture', 'minimal', 'abstract', 'space')
PAGE_SIZE = 12
MAX_PAGE = 20
MAX_QUERY_CHARS = 80
MAX_QUERY_BYTES = 320


def normalize_text(value) -> str:
    if type(value) is not str:
        return ''
    text = unicodedata.normalize('NFC', value).casefold()
    return ' '.join(text.split())


def validate_search_query(value):
    """Return the trimmed query or raise ValueError for malformed input."""
    if type(value) is not str:
        raise ValueError('Invalid search query')
    text = value.strip()
    if not text or len(text) > MAX_QUERY_CHARS or len(text.encode('utf-8')) > MAX_QUERY_BYTES:
        raise ValueError('Invalid search query')
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in text):
        raise ValueError('Invalid search query')
    if '<' in text or '>' in text or '\x00' in text:
        raise ValueError('Invalid search query')
    return text


_CREDIT_HOST_RULES = {
    'curated': {'creator_url': frozenset(), 'source_url': frozenset(), 'license_url': frozenset()},
    'commons': {
        'creator_url': frozenset({'commons.wikimedia.org'}),
        'source_url': frozenset({'commons.wikimedia.org'}),
        'license_url': frozenset({'creativecommons.org'}),
    },
    'pexels': {
        'creator_url': frozenset({'www.pexels.com'}),
        'source_url': frozenset({'www.pexels.com'}),
        'license_url': frozenset({'www.pexels.com'}),
    },
    'unsplash': {
        'creator_url': frozenset({'unsplash.com'}),
        'source_url': frozenset({'unsplash.com'}),
        'license_url': frozenset({'unsplash.com'}),
    },
}


def _port_safe(parsed):
    try:
        return parsed.port is None
    except ValueError:
        return False


def _credit_link_ok(value, allowed_hosts):
    if not isinstance(value, str) or not value or len(value) > 1024:
        return False
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        return False
    if '\\' in value or '#' in value:
        return False
    try:
        parsed = urlsplit(value)
    except ValueError:
        return False
    if parsed.scheme != 'https' or parsed.netloc not in allowed_hosts:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if not _port_safe(parsed):
        return False
    return bool(parsed.path.startswith('/'))


def safe_credit(credit):
    """Return a fresh plain dict with only closed string/link fields; reject HTML."""
    if not isinstance(credit, dict):
        return None
    provider = credit.get('provider')
    if provider not in PROVIDER_IDS:
        return None
    host_rules = _CREDIT_HOST_RULES[provider]
    title = credit.get('title')
    creator = credit.get('creator')
    attribution = credit.get('attribution_text')
    if not all(isinstance(v, str) and v and len(v) <= 240 and '<' not in v and '>' not in v
               and not any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in v)
               for v in (title, creator, attribution)):
        return None
    out = {
        'provider': provider,
        'title': title,
        'creator': creator,
        'creator_url': None,
        'source_url': None,
        'license': None,
        'attribution_text': attribution,
    }
    for key in ('creator_url', 'source_url'):
        value = credit.get(key)
        if value is None:
            continue
        if not _credit_link_ok(value, host_rules[key]):
            return None
        out[key] = value
    lic = credit.get('license')
    if not isinstance(lic, dict):
        return None
    lname = lic.get('name')
    lurl = lic.get('url')
    lver = lic.get('version')
    if not isinstance(lname, str) or not lname or len(lname) > 120 or '<' in lname or '>' in lname:
        return None
    if lurl is not None:
        if not _credit_link_ok(lurl, host_rules['license_url']):
            return None
    if lver is not None and (not isinstance(lver, str) or len(lver) > 32):
        return None
    out['license'] = {'name': lname, 'version': lver, 'url': lurl}
    return out
