"""Reviewed local cover gallery and optional online provider adapters.

- ``curated`` is always available and reads only the packaged manifest/images.
- ``commons`` is keyless but restricted to an explicit reviewed allowlist of
  file IDs, revisions/hashes and approved upload.wikimedia.org paths.
- ``pexels`` activates only with ``PEXELS_API_KEY``.
- ``unsplash`` activates only with BOTH ``UNSPLASH_ACCESS_KEY`` and
  ``UNSPLASH_SELF_HOSTING_APPROVED=true``. A key alone stays disabled.
"""
from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
import unicodedata
from urllib.parse import parse_qsl, urlencode, urlsplit

from . import cover_storage
from ..domain import cover_rules
from ..domain.cover_rules import (
    PROVIDER_IDS, CATEGORIES, PAGE_SIZE, MAX_PAGE, MAX_QUERY_CHARS, MAX_QUERY_BYTES,
    normalize_text, safe_credit,
    validate_search_query as _domain_validate_search_query,
)
from .cover_http import CoverHttpError, EndpointPolicy

logger = logging.getLogger('graphstead.covers')

ALLOWED_IMAGE_MIMES = frozenset({'image/jpeg', 'image/png', 'image/webp'})
PEXELS_ALLOWED_LICENSES = frozenset({'pexels'})
UNSPLASH_ALLOWED_LICENSES = frozenset({'unsplash'})
COMMONS_ALLOWED_LICENSES = frozenset({'cc0', 'public-domain', 'cc-by-4.0'})


class CoverProviderError(Exception):
    CODES = frozenset({
        'provider_unavailable', 'invalid_request', 'invalid_upstream',
        'rate_limited', 'timeout', 'busy', 'transport', 'not_found',
    })

    def __init__(self, code='invalid_upstream', *, retry_after=None, local_cooldown=False):
        safe = code if code in self.CODES else 'invalid_upstream'
        self.code = safe
        self.retry_after = retry_after if isinstance(retry_after, int) and 1 <= retry_after <= 3600 else None
        self.local_cooldown = bool(local_cooldown) and safe == 'rate_limited'
        super().__init__(safe)


# ---------------------------------------------------------------------------
# Text normalization and safe-credit helpers
# ---------------------------------------------------------------------------

def validate_search_query(value):
    try:
        return _domain_validate_search_query(value)
    except ValueError:
        raise CoverProviderError('invalid_request') from None


def _plain_text(value, *, maximum=200, allow_empty=False):
    if type(value) is not str:
        raise CoverProviderError('invalid_upstream')
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        raise CoverProviderError('invalid_upstream')
    if '<' in value or '>' in value or '&' in value:
        raise CoverProviderError('invalid_upstream')
    text = ' '.join(value.split())
    if not text and not allow_empty:
        raise CoverProviderError('invalid_upstream')
    if len(text) > maximum:
        raise CoverProviderError('invalid_upstream')
    return text


def validate_credit_url(url, *, host, path_pattern, allowed_query=()):
    """Validate a credit destination URL and return its canonical https form."""
    if type(url) is not str or len(url) > 1024 or not url.isascii():
        raise CoverProviderError('invalid_upstream')
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in url):
        raise CoverProviderError('invalid_upstream')
    if '\\' in url or '#' in url:
        raise CoverProviderError('invalid_upstream')
    try:
        parts = urlsplit(url)
    except ValueError:
        raise CoverProviderError('invalid_upstream') from None
    if parts.scheme != 'https' or parts.netloc != host:
        raise CoverProviderError('invalid_upstream')
    if parts.username is not None or parts.password is not None or '@' in parts.netloc:
        raise CoverProviderError('invalid_upstream')
    try:
        if parts.port is not None:
            raise CoverProviderError('invalid_upstream')
    except ValueError:
        raise CoverProviderError('invalid_upstream') from None
    if any(seg in ('.', '..') for seg in parts.path.split('/')[1:]):
        raise CoverProviderError('invalid_upstream')
    if not path_pattern.fullmatch(parts.path):
        raise CoverProviderError('invalid_upstream')
    allowed = set(allowed_query)
    pairs = []
    if parts.query:
        for key, value in parse_qsl(parts.query, keep_blank_values=True, strict_parsing=False):
            if key not in allowed:
                raise CoverProviderError('invalid_upstream')
            if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value) or len(value) > 256:
                raise CoverProviderError('invalid_upstream')
            pairs.append((key, value))
    canonical = f'https://{host}{parts.path}'
    if pairs:
        canonical += '?' + urlencode(pairs, doseq=False, quote_via=__import__('urllib.parse', fromlist=['quote']).quote, safe='')
    return canonical


def _credit(*, provider, title, creator, creator_url=None, source_url=None,
            license_name, license_url=None, license_version=None, attribution_text):
    return {
        'provider': provider,
        'title': title,
        'creator': creator,
        'creator_url': creator_url,
        'source_url': source_url,
        'license': {
            'name': license_name,
            'version': license_version,
            'url': license_url,
        },
        'attribution_text': attribution_text,
    }



# ---------------------------------------------------------------------------
# Local curated catalog
# ---------------------------------------------------------------------------

class CuratedCatalog:
    """Immutable packaged gallery, searched fully offline in Korean and English."""

    def __init__(self, package_dir=None):
        self._dir = Path(package_dir) if package_dir is not None else Path(__file__).resolve().parent.parent / 'cover_gallery'
        self._manifest_path = self._dir / 'manifest.json'
        self._entries = []
        self._by_id = {}
        self._load()

    def _load(self):
        try:
            raw = json.loads(self._manifest_path.read_text(encoding='utf-8'))
        except Exception:
            raise CoverProviderError('provider_unavailable') from None
        if not isinstance(raw, dict) or raw.get('version') != 1:
            raise CoverProviderError('provider_unavailable')
        entries = raw.get('entries')
        if not isinstance(entries, list) or not entries:
            raise CoverProviderError('provider_unavailable')
        parsed = []
        for entry in entries:
            if not isinstance(entry, dict):
                raise CoverProviderError('provider_unavailable')
            eid = entry.get('id')
            category = entry.get('category')
            if (type(eid) is not str or not re.fullmatch(r'[a-z0-9][a-z0-9-]{2,63}', eid)
                    or category not in CATEGORIES):
                raise CoverProviderError('provider_unavailable')
            titles = entry.get('title')
            if (not isinstance(titles, dict) or type(titles.get('ko')) is not str
                    or type(titles.get('en')) is not str or not titles['ko'].strip() or not titles['en'].strip()):
                raise CoverProviderError('provider_unavailable')
            tags = entry.get('tags')
            synonyms = entry.get('synonyms', {})
            for field in (tags, synonyms):
                if not isinstance(field, dict):
                    raise CoverProviderError('provider_unavailable')
                for lang in ('ko', 'en'):
                    vals = field.get(lang, [])
                    if not isinstance(vals, list) or any(type(v) is not str or not v.strip() for v in vals):
                        raise CoverProviderError('provider_unavailable')
            variants = entry.get('variants')
            if not isinstance(variants, dict):
                raise CoverProviderError('provider_unavailable')
            resolved_variants = {}
            for size in ('banner', 'card'):
                info = variants.get(size)
                if not isinstance(info, dict):
                    raise CoverProviderError('provider_unavailable')
                rel = info.get('path')
                if (type(rel) is not str or rel.startswith('/') or '..' in rel
                        or not re.fullmatch(r'images/[a-z0-9][a-z0-9-]{2,63}-' + size + r'\.webp', rel)):
                    raise CoverProviderError('provider_unavailable')
                sha = info.get('sha256')
                if type(sha) is not str or not re.fullmatch(r'[0-9a-f]{64}', sha):
                    raise CoverProviderError('provider_unavailable')
                resolved_variants[size] = {
                    'path': self._dir / rel,
                    'sha256': sha,
                    'bytes': info.get('bytes'),
                    'width': info.get('width'),
                    'height': info.get('height'),
                }
            source_dims = entry.get('source_dimensions') or {}
            width = source_dims.get('width') if isinstance(source_dims, dict) else None
            height = source_dims.get('height') if isinstance(source_dims, dict) else None
            if type(width) is not int or type(height) is not int:
                raise CoverProviderError('provider_unavailable')
            credit_base = entry.get('credit')
            if not isinstance(credit_base, dict):
                raise CoverProviderError('provider_unavailable')
            item = {
                'id': eid,
                'category': category,
                'title': {'ko': titles['ko'].strip(), 'en': titles['en'].strip()},
                'tags': {k: [v.strip() for v in tags[k]] for k in ('ko', 'en')},
                'synonyms': {k: [v.strip() for v in synonyms[k]] for k in ('ko', 'en')},
                'width': width,
                'height': height,
                'variants': resolved_variants,
                'credit_base': credit_base,
                'provenance': entry.get('provenance'),
            }
            parsed.append(item)
        self._entries = parsed
        self._by_id = {item['id']: item for item in parsed}

    def all_entries(self):
        return list(self._entries)

    def get(self, entry_id):
        return self._by_id.get(entry_id)

    def label(self, entry, lang='ko'):
        return entry['title']['en' if lang == 'en' else 'ko']

    def credit_for(self, entry, lang='ko'):
        base = entry['credit_base']
        return _credit(
            provider='curated',
            title=self.label(entry, lang),
            creator=base.get('creator', 'Graphstead Original'),
            creator_url=None,
            source_url=None,
            license_name=base.get('license_name', 'Graphstead Original'),
            license_url=None,
            license_version=base.get('license_version'),
            attribution_text=base.get('attribution_text', 'Graphstead Original'),
        )

    def _variant_bytes(self, entry, size):
        info = entry['variants'][size]
        try:
            raw = info['path'].read_bytes()
        except Exception:
            raise CoverProviderError('provider_unavailable') from None
        if cover_storage.sha256_hex(raw) != info['sha256']:
            raise CoverProviderError('provider_unavailable')
        if not cover_storage.is_webp(raw):
            raise CoverProviderError('provider_unavailable')
        return raw

    def card_bytes(self, entry_id):
        entry = self._by_id.get(entry_id)
        if not entry:
            raise CoverProviderError('not_found')
        return self._variant_bytes(entry, 'card')

    def banner_bytes(self, entry_id):
        entry = self._by_id.get(entry_id)
        if not entry:
            raise CoverProviderError('not_found')
        return self._variant_bytes(entry, 'banner')

    def _score(self, entry, query, lang):
        if not query:
            return (2, 0, 0, entry['id'])
        aliases = {'자연': 'nature', '건축': 'architecture', '미니멀': 'minimal', '추상': 'abstract', '우주': 'space'}
        category = normalize_text(entry['category'])
        if aliases.get(query, query) == category:
            return (0, 0, 0, entry['id'])
        titles = [normalize_text(entry['title'][l]) for l in ('ko', 'en')]
        tags = [normalize_text(v) for l in ('ko', 'en') for v in entry['tags'].get(l, [])]
        synonyms = [normalize_text(v) for l in ('ko', 'en') for v in entry['synonyms'].get(l, [])]
        exact_terms = {category, *titles, *tags, *synonyms}
        if query in exact_terms:
            return (1, 0, 0, entry['id'])
        haystack_parts = [category, *titles, *tags, *synonyms]
        haystack = ' '.join(haystack_parts)
        tokens = [t for t in query.split(' ') if t]
        matched = sum(1 for t in tokens if t in haystack)
        if matched == 0:
            return None
        partial = sum(1 for t in tokens if any(t == p or p.startswith(t) for p in haystack_parts))
        return (2, -matched, -partial, entry['id'])

    def search(self, query='', category='all', page=1, lang='ko'):
        if category not in ('all',) + CATEGORIES:
            raise CoverProviderError('invalid_request')
        if type(page) is not int or not 1 <= page <= MAX_PAGE:
            raise CoverProviderError('invalid_request')
        if lang not in ('ko', 'en'):
            raise CoverProviderError('invalid_request')
        normalized = normalize_text(query) if query else ''
        ranked = []
        for entry in self._entries:
            if category != 'all' and entry['category'] != category:
                continue
            score = self._score(entry, normalized, lang)
            if score is not None:
                ranked.append(score)
        ranked.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
        total = len(ranked)
        start = (page - 1) * PAGE_SIZE
        page_items = [self._by_id[row[3]] for row in ranked[start:start + PAGE_SIZE]]
        has_more = start + PAGE_SIZE < total
        items = []
        for entry in page_items:
            items.append({
                'provider': 'curated',
                'source_id': entry['id'],
                'label': self.label(entry, lang),
                'category': entry['category'],
                'width': entry['width'],
                'height': entry['height'],
                'credit': self.credit_for(entry, lang),
                'preview_kind': 'bundled',
                'preview_ref': entry['id'],
                'master_kind': 'bundled',
                'master_ref': entry['id'],
            })
        return {'items': items, 'has_more': has_more}


# ---------------------------------------------------------------------------
# Provider environment and optional remote adapters
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ProviderSettings:
    pexels_key: str | None = None
    unsplash_key: str | None = None
    unsplash_self_hosting_approved: bool = False

    @classmethod
    def from_env(cls, env=None):
        source = os.environ if env is None else env
        def valid_key(name):
            value = source.get(name)
            if type(value) is not str or not value or len(value) > 512:
                return None
            if any(ord(ch) < 0x21 or ord(ch) > 0x7e for ch in value):
                return None
            return value
        return cls(
            pexels_key=valid_key('PEXELS_API_KEY'),
            unsplash_key=valid_key('UNSPLASH_ACCESS_KEY'),
            unsplash_self_hosting_approved=(source.get('UNSPLASH_SELF_HOSTING_APPROVED') == 'true'),
        )

    @property
    def pexels_enabled(self):
        return self.pexels_key is not None

    @property
    def unsplash_enabled(self):
        return self.unsplash_key is not None and self.unsplash_self_hosting_approved is True

    def __repr__(self):
        return (f'ProviderSettings(pexels_enabled={self.pexels_enabled}, '
                f'unsplash_enabled={self.unsplash_enabled})')


# ---- Endpoint policies ----------------------------------------------------
COMMONS_API_POLICY = EndpointPolicy(
    hosts=frozenset({'commons.wikimedia.org'}),
    path_patterns=(re.compile(r'/w/api\.php'),),
)
COMMONS_MEDIA_POLICY = EndpointPolicy(
    hosts=frozenset({'upload.wikimedia.org'}),
    path_patterns=(re.compile(r'/wikipedia/commons/(?:thumb/)?[A-Za-z0-9][A-Za-z0-9._/-]*'),),
)
PEXELS_API_POLICY = EndpointPolicy(
    hosts=frozenset({'api.pexels.com'}),
    path_patterns=(re.compile(r'/v1/search'),),
    credential_hosts=frozenset({'api.pexels.com'}),
)
PEXELS_MEDIA_POLICY = EndpointPolicy(
    hosts=frozenset({'images.pexels.com'}),
    path_patterns=(re.compile(r'/photos/[0-9]{1,12}/[A-Za-z0-9._-]+\.(?:jpeg|jpg|png|webp)'),),
)
UNSPLASH_API_POLICY = EndpointPolicy(
    hosts=frozenset({'api.unsplash.com'}),
    path_patterns=(re.compile(r'/search/photos'),),
    credential_hosts=frozenset({'api.unsplash.com'}),
)
UNSPLASH_MEDIA_POLICY = EndpointPolicy(
    hosts=frozenset({'images.unsplash.com'}),
    path_patterns=(re.compile(r'/photo-[A-Za-z0-9_-]{8,80}'),),
)
UNSPLASH_REPORT_POLICY = EndpointPolicy(
    hosts=frozenset({'unsplash.com'}),
    path_patterns=(re.compile(r'/photos/[A-Za-z0-9_-]{6,32}/download'),),
    credential_hosts=frozenset({'unsplash.com'}),
)

_PEXELS_CREDIT_PATH = re.compile(r'/@[A-Za-z0-9_-]{1,64}')
_UNSPLASH_PROFILE_PATH = re.compile(r'/@[A-Za-z0-9_]{1,40}')
_UNSPLASH_PHOTO_PATH = re.compile(r'/photos/[A-Za-z0-9_-]{6,40}')
_COMMONS_FILE_PAGE_PATH = re.compile(r'/wiki/File:[A-Za-z0-9._-]{1,180}')
_MEDIA_QUERY_LIMITS = {
    'pexels': {
        'auto': {'compress'}, 'cs': {'tinysrgb'}, 'fit': {'crop'},
    },
    'unsplash': {
        'auto': {'format'}, 'fit': {'max', 'crop', 'clip'},
        'crop': {'faces', 'entropy', 'edges', 'top', 'bottom', 'left', 'right', 'center'},
        'fm': {'jpg', 'jpeg', 'png', 'webp'},
    },
}


def _parse_media_url(url, *, provider, photo_id=None):
    """Parse an upstream media URL into a canonical host/path/closed-params tuple."""
    if type(url) is not str or len(url) > 2048 or not url.isascii():
        raise CoverProviderError('invalid_upstream')
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in url):
        raise CoverProviderError('invalid_upstream')
    if '\\' in url or '#' in url:
        raise CoverProviderError('invalid_upstream')
    try:
        parts = urlsplit(url)
    except ValueError:
        raise CoverProviderError('invalid_upstream') from None
    if parts.scheme != 'https' or parts.username is not None or parts.password is not None or '@' in parts.netloc:
        raise CoverProviderError('invalid_upstream')
    try:
        if parts.port is not None:
            raise CoverProviderError('invalid_upstream')
    except ValueError:
        raise CoverProviderError('invalid_upstream') from None
    host = parts.netloc
    if provider == 'pexels':
        if host != 'images.pexels.com':
            raise CoverProviderError('invalid_upstream')
        if not re.fullmatch(r'/photos/[0-9]{1,12}/[A-Za-z0-9._-]+\.(?:jpeg|jpg|png|webp)', parts.path):
            raise CoverProviderError('invalid_upstream')
        match = re.match(r'/photos/([0-9]{1,12})/', parts.path)
        if not match or (photo_id is not None and match.group(1) != str(photo_id)):
            raise CoverProviderError('invalid_upstream')
    elif provider == 'unsplash':
        if host != 'images.unsplash.com':
            raise CoverProviderError('invalid_upstream')
        if not re.fullmatch(r'/photo-[A-Za-z0-9_-]{8,80}', parts.path):
            raise CoverProviderError('invalid_upstream')
    else:
        raise CoverProviderError('invalid_upstream')
    limits = _MEDIA_QUERY_LIMITS[provider]
    pairs = []
    if parts.query:
        for key, value in parse_qsl(parts.query, keep_blank_values=True, strict_parsing=False):
            if key not in limits and key not in ('ixid', 'ixlib', 'w', 'h', 'q'):
                raise CoverProviderError('invalid_upstream')
            if key in ('w', 'h'):
                if not value.isdigit() or not 1 <= int(value) <= 4000:
                    raise CoverProviderError('invalid_upstream')
            elif key == 'q':
                if not value.isdigit() or not 1 <= int(value) <= 100:
                    raise CoverProviderError('invalid_upstream')
            elif key in ('ixid', 'ixlib'):
                if not re.fullmatch(r'[A-Za-z0-9._-]{1,128}', value):
                    raise CoverProviderError('invalid_upstream')
            else:
                if value not in limits[key]:
                    raise CoverProviderError('invalid_upstream')
            pairs.append((key, value))
    return host, parts.path, pairs


def _json_no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise CoverProviderError('invalid_upstream')
        result[key] = value
    return result


def _parse_json(body, content_type):
    if type(content_type) is not str:
        raise CoverProviderError('invalid_upstream')
    media = content_type.split(';', 1)[0].strip().lower()
    if media != 'application/json':
        raise CoverProviderError('invalid_upstream')
    try:
        text = body.decode('utf-8')
    except (UnicodeDecodeError, AttributeError):
        raise CoverProviderError('invalid_upstream') from None
    def reject_constant(_value):
        raise CoverProviderError('invalid_upstream')
    try:
        return json.loads(text, object_pairs_hook=_json_no_duplicates, parse_constant=reject_constant)
    except CoverProviderError:
        raise
    except (ValueError, TypeError):
        raise CoverProviderError('invalid_upstream') from None


def _map_http_error(error):
    if isinstance(error, CoverHttpError):
        code = error.code
        if code == 'rate_limited':
            return CoverProviderError(
                'rate_limited', retry_after=error.retry_after,
                local_cooldown=bool(getattr(error, 'local_cooldown', False)),
            )
        if code in ('timeout',):
            return CoverProviderError('timeout')
        if code in ('busy',):
            return CoverProviderError('busy')
        if code in ('invalid_request',):
            return CoverProviderError('invalid_request')
        if code in ('redirect', 'ssrf', 'invalid_upstream'):
            return CoverProviderError('invalid_upstream')
        return CoverProviderError('transport')
    return CoverProviderError('invalid_upstream')


class CoverProviders:
    """Registry combining local curated search with optional remote adapters."""

    def __init__(self, *, settings=None, http=None, catalog=None,
                 commons_reviewed=None, env=None):
        self.settings = settings if settings is not None else ProviderSettings.from_env(env)
        self.http = http
        self.catalog = catalog if catalog is not None else CuratedCatalog()
        self.commons_reviewed = dict(commons_reviewed or {})

    # ---- availability -------------------------------------------------
    def availability(self):
        return [
            {'id': 'curated', 'available': True},
            {'id': 'commons', 'available': bool(self.commons_reviewed)},
            {'id': 'pexels', 'available': self.settings.pexels_enabled},
            {'id': 'unsplash', 'available': self.settings.unsplash_enabled},
        ]

    def available_ids(self):
        return [row['id'] for row in self.availability() if row['available']]

    # ---- read-only cooldown queries ----------------------------------
    def cooldown_remaining(self, provider):
        http = self.http
        if http is None:
            return 0.0
        check = getattr(http, 'cooldown_remaining', None)
        if not callable(check):
            return 0.0
        try:
            remaining = check(provider)
        except Exception:
            return 0.0
        if isinstance(remaining, bool) or not isinstance(remaining, (int, float)):
            return 0.0
        return max(0.0, float(remaining))

    def is_cooling_down(self, provider):
        return self.cooldown_remaining(provider) > 0

    # ---- search -------------------------------------------------------
    def search(self, provider, query, *, category='all', page=1, lang='ko', user_key='anonymous'):
        if provider not in PROVIDER_IDS:
            raise CoverProviderError('invalid_request')
        if type(page) is not int or not 1 <= page <= MAX_PAGE or category not in ('all',) + CATEGORIES:
            raise CoverProviderError('invalid_request')
        if lang not in ('ko', 'en'):
            raise CoverProviderError('invalid_request')
        if provider == 'curated':
            text = '' if query is None or query == '' else validate_search_query(query)
            return self.catalog.search(text, category, page, lang)
        text = validate_search_query(query)
        if provider == 'commons':
            if not self.commons_reviewed:
                raise CoverProviderError('provider_unavailable')
            return self._search_commons(text, category, page, lang, user_key)
        if provider == 'pexels':
            if not self.settings.pexels_enabled:
                raise CoverProviderError('provider_unavailable')
            return self._search_pexels(text, page, lang, user_key)
        if not self.settings.unsplash_enabled:
            raise CoverProviderError('provider_unavailable')
        return self._search_unsplash(text, page, lang, user_key)

    def _call(self, **kwargs):
        if self.http is None:
            raise CoverProviderError('provider_unavailable')
        try:
            return self.http.request(**kwargs)
        except CoverProviderError:
            raise
        except Exception as error:
            raise _map_http_error(error) from None

    def _search_commons(self, query, category, page, lang, user_key):
        if category not in ('all', 'nature', 'architecture', 'minimal', 'abstract', 'space'):
            raise CoverProviderError('invalid_request')
        params = [
            ('action', 'query'),
            ('format', 'json'),
            ('formatversion', '2'),
            ('generator', 'search'),
            ('gsrsearch', query),
            ('gsrnamespace', '6'),
            ('gsrlimit', str(PAGE_SIZE)),
            ('gsroffset', str((page - 1) * PAGE_SIZE)),
            ('prop', 'imageinfo'),
            ('iiprop', 'url|mime|size|sha1|extmetadata'),
            ('iiurlwidth', '640'),
        ]
        response = self._call(
            provider='commons', host='commons.wikimedia.org', path='/w/api.php',
            params=params, policy=COMMONS_API_POLICY, kind='metadata', user_key=user_key,
            credential=None, credential_scheme=None,
            user_agent='Graphstead/1.0 (self-hosted cover search)',
        )
        payload = _parse_json(response.body, response.content_type)
        if not isinstance(payload, dict):
            raise CoverProviderError('invalid_upstream')
        query_obj = payload.get('query')
        pages = query_obj.get('pages') if isinstance(query_obj, dict) else []
        if pages is None:
            pages = []
        if not isinstance(pages, list):
            raise CoverProviderError('invalid_upstream')
        items = []
        for item in pages:
            if not isinstance(item, dict):
                continue
            candidate = self._validate_commons_page(item, category, lang)
            if candidate is not None:
                items.append(candidate)
            if len(items) >= PAGE_SIZE:
                break
        continue_token = payload.get('continue')
        has_more = isinstance(continue_token, dict) and 'offset' in continue_token
        if not has_more and len(pages) >= PAGE_SIZE and payload.get('query', {}).get('searchinfo'):
            info = payload['query']['searchinfo']
            if isinstance(info, dict) and isinstance(info.get('totalhits'), int):
                has_more = info['totalhits'] > page * PAGE_SIZE
        return {'items': items, 'has_more': bool(has_more)}

    def _validate_commons_page(self, page_obj, category, lang):
        title = page_obj.get('title')
        if type(title) is not str or title not in self.commons_reviewed:
            return None
        record = self.commons_reviewed[title]
        if record.get('license') not in COMMONS_ALLOWED_LICENSES:
            return None
        try:
            if page_obj.get('pageid') != record.get('pageid'):
                return None
            if page_obj.get('lastrevid') != record.get('revision'):
                return None
            infos = page_obj.get('imageinfo')
            if not isinstance(infos, list) or len(infos) != 1 or not isinstance(infos[0], dict):
                return None
            info = infos[0]
            live_sha = info.get('sha1')
            if not isinstance(live_sha, str) or live_sha.lower() != str(record.get('sha1', '')).lower():
                return None
            if info.get('mime') != record.get('mime') or info.get('mime') not in ALLOWED_IMAGE_MIMES:
                return None
            if (info.get('width') != record.get('width') or info.get('height') != record.get('height')):
                return None
            if record.get('width', 0) < 2400 or record.get('height', 0) < 1350:
                return None
            if category != 'all' and record.get('category') != category:
                return None
            preview_host, preview_path, preview_params = self._commons_media(record.get('preview_path'))
            master_host, master_path, master_params = self._commons_media(record.get('master_path'))
            license_info = record.get('license_record')
            if not isinstance(license_info, dict):
                return None
            credit = _credit(
                provider='commons',
                title=_plain_text(record.get('title_text') or title.removeprefix('File:')),
                creator=_plain_text(record.get('creator') or ''),
                creator_url=None,
                source_url=validate_credit_url(
                    record.get('source_url'), host='commons.wikimedia.org',
                    path_pattern=_COMMONS_FILE_PAGE_PATH),
                license_name=_plain_text(license_info.get('name')),
                license_url=validate_credit_url(
                    license_info.get('url'), host='creativecommons.org',
                    path_pattern=re.compile(r'/(?:licenses|publicdomain)/[A-Za-z0-9./-]{1,120}')),
                license_version=license_info.get('version'),
                attribution_text=_plain_text(record.get('attribution_text') or ''),
            )
            return {
                'provider': 'commons',
                'source_id': str(record['pageid']),
                'label': _plain_text(record.get('title_text') or title.removeprefix('File:')),
                'category': record.get('category', 'nature'),
                'width': record.get('width'),
                'height': record.get('height'),
                'credit': credit,
                'preview_kind': 'remote',
                'preview': {
                    'host': preview_host, 'path': preview_path, 'params': preview_params,
                    'policy': 'commons', 'mime': record.get('mime'),
                },
                'master_kind': 'remote',
                'master': {
                    'host': master_host, 'path': master_path, 'params': master_params,
                    'policy': 'commons', 'mime': record.get('mime'),
                },
            }
        except (CoverProviderError, ValueError, KeyError, TypeError):
            return None

    def _commons_media(self, path):
        if type(path) is not str or not path.startswith('/') or any(t in path for t in ('?', '#', '%', '\\', '//')):
            raise CoverProviderError('invalid_upstream')
        if any(seg in ('.', '..') for seg in path.split('/')[1:]):
            raise CoverProviderError('invalid_upstream')
        if len(path) > 512 or not COMMONS_MEDIA_POLICY.path_patterns[0].fullmatch(path):
            raise CoverProviderError('invalid_upstream')
        # Build request without DNS: media validation happens at fetch time.
        return 'upload.wikimedia.org', path, []

    def _search_pexels(self, query, page, lang, user_key):
        params = [
            ('query', query),
            ('per_page', str(PAGE_SIZE)),
            ('page', str(page)),
            ('orientation', 'landscape'),
            ('locale', 'ko-KR' if lang == 'ko' else 'en-US'),
        ]
        response = self._call(
            provider='pexels', host='api.pexels.com', path='/v1/search', params=params,
            policy=PEXELS_API_POLICY, kind='metadata', user_key=user_key,
            credential=self.settings.pexels_key, credential_scheme='bearer',
            user_agent=None,
        )
        payload = _parse_json(response.body, response.content_type)
        if not isinstance(payload, dict):
            raise CoverProviderError('invalid_upstream')
        photos = payload.get('photos')
        if not isinstance(photos, list):
            raise CoverProviderError('invalid_upstream')
        items = []
        for photo in photos:
            candidate = self._validate_pexels_photo(photo)
            if candidate is not None:
                items.append(candidate)
            if len(items) >= PAGE_SIZE:
                break
        total = payload.get('total_results')
        has_more = isinstance(total, int) and total > page * PAGE_SIZE and bool(photos)
        if not isinstance(total, int):
            has_more = len(photos) >= PAGE_SIZE
        return {'items': items, 'has_more': bool(has_more and page < MAX_PAGE)}

    def _validate_pexels_photo(self, photo):
        if not isinstance(photo, dict):
            return None
        try:
            raw_id = photo.get('id')
            if type(raw_id) is int:
                photo_id = str(raw_id)
            elif type(raw_id) is str and raw_id.isdigit():
                photo_id = raw_id
            else:
                return None
            if not re.fullmatch(r'[1-9][0-9]{0,11}', photo_id):
                return None
            width = photo.get('width')
            height = photo.get('height')
            if (type(width) is not int or type(height) is not int
                    or width < 1920 or height < 1080 or width <= height):
                return None
            photographer = _plain_text(photo.get('photographer'), maximum=120)
            photographer_url = validate_credit_url(
                photo.get('photographer_url'), host='www.pexels.com',
                path_pattern=_PEXELS_CREDIT_PATH,
            )
            source_url = validate_credit_url(
                photo.get('url'), host='www.pexels.com',
                path_pattern=re.compile(r'/photo/[A-Za-z0-9._-]{1,120}-' + photo_id + r'/'),
            )
            src = photo.get('src')
            if not isinstance(src, dict):
                return None
            orig = _parse_media_url(src.get('original'), provider='pexels', photo_id=photo_id)
            # Preview requests a bounded approved variant on the same photo path.
            preview_host, preview_path, _ignored = orig
            preview_params = [('auto', 'compress'), ('cs', 'tinysrgb'), ('w', '640')]
            master_params = [('auto', 'compress'), ('cs', 'tinysrgb'), ('w', '2560')]
            alt = photo.get('alt')
            title = _plain_text(alt, maximum=200) if isinstance(alt, str) and alt.strip() else f'Pexels photo {photo_id}'
            credit = _credit(
                provider='pexels', title=title, creator=photographer,
                creator_url=photographer_url, source_url=source_url,
                license_name='Pexels License', license_version='1.0',
                license_url='https://www.pexels.com/license/',
                attribution_text=f'Photo by {photographer} on Pexels',
            )
            return {
                'provider': 'pexels',
                'source_id': photo_id,
                'label': title,
                'category': 'all',
                'width': width,
                'height': height,
                'credit': credit,
                'preview_kind': 'remote',
                'preview': {
                    'host': preview_host, 'path': preview_path, 'params': preview_params,
                    'policy': 'pexels', 'mime': None,
                },
                'master_kind': 'remote',
                'master': {
                    'host': preview_host, 'path': preview_path, 'params': master_params,
                    'policy': 'pexels', 'mime': None,
                },
            }
        except (CoverProviderError, KeyError, TypeError, ValueError):
            return None

    def _search_unsplash(self, query, page, lang, user_key):
        params = [
            ('query', query),
            ('per_page', str(PAGE_SIZE)),
            ('page', str(page)),
            ('orientation', 'landscape'),
            ('content_filter', 'high'),
        ]
        response = self._call(
            provider='unsplash', host='api.unsplash.com', path='/search/photos', params=params,
            policy=UNSPLASH_API_POLICY, kind='metadata', user_key=user_key,
            credential=self.settings.unsplash_key, credential_scheme='client-id',
            user_agent=None,
        )
        payload = _parse_json(response.body, response.content_type)
        if not isinstance(payload, dict):
            raise CoverProviderError('invalid_upstream')
        results = payload.get('results')
        if not isinstance(results, list):
            raise CoverProviderError('invalid_upstream')
        items = []
        for photo in results:
            candidate = self._validate_unsplash_photo(photo)
            if candidate is not None:
                items.append(candidate)
            if len(items) >= PAGE_SIZE:
                break
        total = payload.get('total')
        has_more = isinstance(total, int) and total > page * PAGE_SIZE and bool(results)
        if not isinstance(total, int):
            has_more = len(results) >= PAGE_SIZE
        return {'items': items, 'has_more': bool(has_more and page < MAX_PAGE)}

    def _validate_unsplash_photo(self, photo):
        if not isinstance(photo, dict):
            return None
        try:
            photo_id = photo.get('id')
            if type(photo_id) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{6,32}', photo_id):
                return None
            width = photo.get('width')
            height = photo.get('height')
            if (type(width) is not int or type(height) is not int
                    or width < 1920 or height < 1080 or width <= height):
                return None
            user = photo.get('user')
            if not isinstance(user, dict):
                return None
            creator = _plain_text(user.get('name'), maximum=120)
            username = user.get('username')
            if type(username) is not str or not re.fullmatch(r'[A-Za-z0-9_]{1,40}', username):
                return None
            user_links = user.get('links')
            if not isinstance(user_links, dict):
                return None
            profile = validate_credit_url(
                user_links.get('html'), host='unsplash.com', path_pattern=_UNSPLASH_PROFILE_PATH,
            )
            photo_links = photo.get('links')
            if not isinstance(photo_links, dict):
                return None
            source = validate_credit_url(
                photo_links.get('html'), host='unsplash.com', path_pattern=_UNSPLASH_PHOTO_PATH,
            )
            if not source.rstrip('/').endswith('/' + photo_id):
                # Unsplash links use /photos/{id} or /photos/{slug}-{id}; exact suffix pins ID.
                if f'-{photo_id}' not in source.rsplit('/', 1)[-1]:
                    return None
            download_location = photo.get('download_location')
            if type(download_location) is not str:
                return None
            try:
                dl = urlsplit(download_location)
            except ValueError:
                return None
            if (dl.scheme != 'https' or dl.netloc != 'unsplash.com'
                    or dl.username is not None or dl.password is not None or dl.fragment):
                return None
            if dl.path != f'/photos/{photo_id}/download':
                return None
            allowed_dl = {'force', 'ixid'}
            dl_params = []
            if dl.query:
                for key, value in parse_qsl(dl.query, keep_blank_values=True, strict_parsing=False):
                    if key not in allowed_dl:
                        return None
                    if key == 'force' and value not in ('true', 'false', ''):
                        return None
                    if key == 'ixid' and not re.fullmatch(r'[A-Za-z0-9._-]{1,128}', value):
                        return None
                    dl_params.append((key, value))
            urls = photo.get('urls')
            if not isinstance(urls, dict):
                return None
            raw_host, raw_path, raw_params = _parse_media_url(urls.get('raw'), provider='unsplash')
            # Rebuild bounded variants on the validated raw media path.
            keep = [(k, v) for k, v in raw_params if k in ('ixid', 'ixlib')]
            preview_params = [('auto', 'format'), ('fit', 'max'), ('fm', 'jpg'), ('q', '70'), ('w', '640')] + [
                pair for pair in keep if pair[0] == 'ixid']
            master_params = [('auto', 'format'), ('fit', 'max'), ('fm', 'jpg'), ('q', '85'), ('w', '2560')] + [
                pair for pair in keep if pair[0] == 'ixid']
            alt = photo.get('alt_description') or photo.get('description')
            title = _plain_text(alt, maximum=200) if isinstance(alt, str) and alt.strip() else f'Unsplash photo {photo_id}'
            credit = _credit(
                provider='unsplash', title=title, creator=creator,
                creator_url=profile + '?utm_source=graphstead&utm_medium=referral',
                source_url=source + '?utm_source=graphstead&utm_medium=referral',
                license_name='Unsplash License', license_version='1.0',
                license_url='https://unsplash.com/license',
                attribution_text=f'Photo by {creator} on Unsplash',
            )
            return {
                'provider': 'unsplash',
                'source_id': photo_id,
                'label': title,
                'category': 'all',
                'width': width,
                'height': height,
                'credit': credit,
                'preview_kind': 'remote',
                'preview': {
                    'host': raw_host, 'path': raw_path, 'params': preview_params,
                    'policy': 'unsplash', 'mime': None,
                },
                'master_kind': 'remote',
                'master': {
                    'host': raw_host, 'path': raw_path, 'params': master_params,
                    'policy': 'unsplash', 'mime': None,
                },
                'download_location': {'path': f'/photos/{photo_id}/download', 'params': dl_params},
            }
        except (CoverProviderError, KeyError, TypeError, ValueError):
            return None

    # ---- media --------------------------------------------------------
    def bundled_variant(self, entry_id, size):
        if size == 'card':
            return self.catalog.card_bytes(entry_id)
        if size == 'banner':
            return self.catalog.banner_bytes(entry_id)
        raise CoverProviderError('invalid_request')

    def fetch_preview(self, candidate, *, user_key='anonymous'):
        if candidate['preview_kind'] == 'bundled':
            return self.bundled_variant(candidate['preview_ref'], 'card')
        info = candidate['preview']
        provider = candidate['provider']
        policy_map = {
            'commons': COMMONS_MEDIA_POLICY,
            'pexels': PEXELS_MEDIA_POLICY,
            'unsplash': UNSPLASH_MEDIA_POLICY,
        }
        response = self._call(
            provider=provider, host=info['host'], path=info['path'], params=info['params'],
            policy=policy_map[info['policy']], kind='preview', user_key=user_key,
            credential=None, credential_scheme=None, user_agent=None,
        )
        if getattr(response, 'status', 200) != 200:
            raise CoverProviderError('invalid_upstream')
        mime = _single_image_mime(response.content_type)
        if info.get('mime') and mime != info['mime']:
            raise CoverProviderError('invalid_upstream')
        if len(response.body) > 512 * 1024 or not response.body:
            raise CoverProviderError('invalid_upstream')
        return response.body, mime

    def fetch_master(self, candidate, *, user_key='anonymous'):
        if candidate['master_kind'] == 'bundled':
            return self.bundled_variant(candidate['master_ref'], 'banner'), 'image/webp'
        info = candidate['master']
        provider = candidate['provider']
        policy_map = {
            'commons': COMMONS_MEDIA_POLICY,
            'pexels': PEXELS_MEDIA_POLICY,
            'unsplash': UNSPLASH_MEDIA_POLICY,
        }
        response = self._call(
            provider=provider, host=info['host'], path=info['path'], params=info['params'],
            policy=policy_map[info['policy']], kind='master', user_key=user_key,
            credential=None, credential_scheme=None, user_agent=None,
        )
        if getattr(response, 'status', 200) != 200:
            raise CoverProviderError('invalid_upstream')
        mime = _single_image_mime(response.content_type)
        if info.get('mime') and mime != info['mime']:
            raise CoverProviderError('invalid_upstream')
        if len(response.body) > 5 * 1024 * 1024 or not response.body:
            raise CoverProviderError('invalid_upstream')
        return response.body, mime

    # ---- optional Unsplash server-side reporting ----------------------
    def report_download(self, source_id, *, user_key='anonymous'):
        if not self.settings.unsplash_enabled or self.http is None:
            raise CoverProviderError('provider_unavailable')
        if type(source_id) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{6,32}', source_id):
            raise CoverProviderError('invalid_request')
        response = self._call(
            provider='unsplash', host='unsplash.com',
            path=f'/photos/{source_id}/download',
            params=[('force', 'true')], policy=UNSPLASH_REPORT_POLICY,
            kind='metadata', user_key=user_key,
            credential=self.settings.unsplash_key, credential_scheme='client-id',
            user_agent=None,
        )
        if response.status != 200:
            raise CoverProviderError('invalid_upstream')
        return True


def _single_image_mime(content_type):
    if type(content_type) is not str:
        raise CoverProviderError('invalid_upstream')
    parts = [p.strip().lower() for p in content_type.split(';')]
    if not parts or parts[0] not in ALLOWED_IMAGE_MIMES:
        raise CoverProviderError('invalid_upstream')
    if len(parts) > 1 and not all(p == 'charset=binary' or p.startswith('charset=') for p in parts[1:]):
        # Image MIME must be a single canonical type; parameters other than a
        # binary charset are not accepted.
        raise CoverProviderError('invalid_upstream')
    return parts[0]
