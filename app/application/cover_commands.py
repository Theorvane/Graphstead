"""Cover picker/selection orchestration behind injected catalog/provider/clock/storage interfaces."""
from collections import OrderedDict, deque
from dataclasses import dataclass, replace
import hashlib
import json
import logging
import re
import secrets
import threading
import time
import uuid

from .. import collection_store, cover_store
from ..access import AccessScope
from ..domain import cover_rules
from ..domain.access import Principal
from ..domain.cover_rules import (
    CATEGORIES, PAGE_SIZE, PROVIDER_IDS, safe_credit, validate_search_query,
)

logger = logging.getLogger('graphstead.covers')

CANDIDATE_TTL_SECONDS = 600
CANDIDATE_CACHE_BYTES = 32 * 1024 * 1024
CANDIDATE_CACHE_MAX_ENTRIES = 8192
REPORTING_MAX_ATTEMPTS = 3
_CANDIDATE_ID_RE = re.compile(r'[0-9a-f]{32}', re.ASCII)
_UUID_RE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.ASCII)

# Sliding-window limits per 60 seconds (user, workspace).
SEARCH_LIMITS = (('search:user', 10), ('search:ws', 30))
PREVIEW_LIMITS = (('preview:user', 60), ('preview:ws', 180))
SELECT_LIMITS = (('select:user', 5), ('select:ws', 15))
MEDIA_LIMITS = (('media:user', 600), ('media:ws', 1200))


class CoverCommandError(Exception):
    """Fixed safe status/code/retry tuple; adapters translate to HTTP responses."""
    def __init__(self, status, code, *, retry_after=None):
        self.status = int(status)
        self.code = code if isinstance(code, str) and re.fullmatch(r'[a-z_]{1,48}', code) else 'cover_unavailable'
        self.retry_after = retry_after if isinstance(retry_after, int) and 1 <= retry_after <= 3600 else None
        super().__init__(self.code)


def _http_error(status, code, retry_after=None):
    raise CoverCommandError(status, code, retry_after=retry_after)


def canonical_uuid(value, *, status=400, code='cover_invalid'):
    if type(value) is not str or not _UUID_RE.fullmatch(value):
        _http_error(status, code)
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        _http_error(status, code)
    if str(parsed) != value:
        _http_error(status, code)
    return value


def parse_target(value):
    """Strict closed target union; returns canonical fresh dict."""
    if not isinstance(value, dict):
        _http_error(400, 'cover_invalid')
    kind = value.get('kind')
    if kind == 'note':
        if set(value.keys()) != {'kind', 'id'}:
            _http_error(400, 'cover_invalid')
        return {'kind': 'note', 'id': canonical_uuid(value.get('id'))}
    if kind == 'item':
        if set(value.keys()) != {'kind', 'collection_id', 'id'}:
            _http_error(400, 'cover_invalid')
        return {
            'kind': 'item',
            'collection_id': canonical_uuid(value.get('collection_id')),
            'id': canonical_uuid(value.get('id')),
        }
    if kind == 'draft':
        if set(value.keys()) != {'kind', 'nonce'}:
            _http_error(400, 'cover_invalid')
        return {'kind': 'draft', 'nonce': canonical_uuid(value.get('nonce'))}
    _http_error(400, 'cover_invalid')


def target_json(target):
    return json.dumps(target, sort_keys=True, separators=(',', ':'))


def scoped_scope(scope, workspace_id):
    return AccessScope(
        Principal(scope.principal.user_id, workspace_id, scope.principal.token_id),
        state=scope.state,
    )


def _require_note_write(c, scope, nid):
    try:
        scope.require(nid, 'write', c)
    except Exception:
        _http_error(404, 'cover_unavailable')
    row = c.execute(
        'SELECT id, workspace_id, cover FROM notes WHERE id=%s AND NOT deleted',
        (nid,),
    ).fetchone()
    if not row:
        _http_error(404, 'cover_unavailable')
    return row


def authorize_target_write(c, scope, target):
    """Validate live write access for a target; returns context dict."""
    kind = target['kind']
    if kind == 'note':
        row = _require_note_write(c, scope, target['id'])
        return {
            'kind': 'note', 'target': target, 'workspace_id': str(row['workspace_id']),
            'note_id': target['id'], 'collection_id': None, 'item_id': None,
        }
    if kind == 'draft':
        try:
            scope.can_create(c)
        except Exception:
            _http_error(403, 'cover_forbidden')
        return {
            'kind': 'draft', 'target': target, 'workspace_id': scope.principal.workspace_id,
            'note_id': None, 'collection_id': None, 'item_id': None,
        }
    # item
    wid = scope.principal.workspace_id
    try:
        scope.can_create(c)
    except Exception:
        _http_error(403, 'cover_forbidden')
    cid, iid = target['collection_id'], target['id']
    if not c.execute('SELECT 1 FROM collections WHERE id=%s AND workspace_id=%s', (cid, wid)).fetchone():
        _http_error(404, 'cover_unavailable')
    readable = collection_store.readable_note_ids(scope, c)
    eff = collection_store.load_effective_item(c, wid, cid, iid, readable)
    if not eff:
        _http_error(404, 'cover_unavailable')
    linked = str(eff['note_id']) if eff.get('note_id') else None
    if linked:
        try:
            scope.require(linked, 'write', c)
        except Exception:
            _http_error(404, 'cover_unavailable')
    return {
        'kind': 'item', 'target': target, 'workspace_id': wid,
        'note_id': linked, 'collection_id': cid, 'item_id': iid,
    }


def authorize_target_read(c, scope, target):
    """Read access check for resolve/media; returns workspace or None."""
    kind = target['kind']
    if kind == 'note':
        nid = target['id']
        row = c.execute(
            'SELECT id, workspace_id, cover FROM notes WHERE id=%s AND NOT deleted', (nid,)
        ).fetchone()
        if not row or nid not in scope.ids(c, 'read'):
            return None
        return {'kind': 'note', 'workspace_id': str(row['workspace_id'])}
    if kind == 'item':
        wid = scope.principal.workspace_id
        if not c.execute('SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                         (wid, scope.principal.user_id)).fetchone():
            return None
        cid, iid = target['collection_id'], target['id']
        if not c.execute('SELECT 1 FROM collections WHERE id=%s AND workspace_id=%s', (cid, wid)).fetchone():
            return None
        readable = collection_store.readable_note_ids(scope, c)
        if not collection_store.load_effective_item(c, wid, cid, iid, readable):
            return None
        return {'kind': 'item', 'workspace_id': wid}
    if kind == 'draft':
        try:
            scope.can_create(c)
        except Exception:
            return None
        return {'kind': 'draft', 'workspace_id': scope.principal.workspace_id}
    return None


def _authorize_candidate_context(scope, c, candidate):
    """Reauthorize the stored candidate context with a workspace-scoped identity."""
    target = candidate.target
    workspace_id = candidate.workspace_id
    scoped = scoped_scope(scope, workspace_id)
    if target is not None:
        if target['kind'] == 'note':
            # A direct note share may cross the active workspace.
            authorize_target_write(c, scoped, target)
        else:
            authorize_target_write(c, scoped, target)
        return scoped
    # Workspace-wide picker: active workspace editor/owner required.
    try:
        scoped.can_create(c)
    except Exception:
        _http_error(403, 'cover_forbidden')
    return scoped


# ---------------------------------------------------------------------------
# Bounded candidate cache and sliding-window limiter
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Candidate:
    id: str
    user_id: str
    session_id: str
    workspace_id: str
    provider: str
    target: dict | None
    source_id: str
    label: str
    category: str
    width: int
    height: int
    credit: dict
    payload: dict
    expires_at: float
    preview_bytes: bytes | None = None


class CandidateCache:
    def __init__(self, *, max_bytes=CANDIDATE_CACHE_BYTES, max_entries=CANDIDATE_CACHE_MAX_ENTRIES):
        self.max_bytes = int(max_bytes)
        self.max_entries = int(max_entries)
        self._entries = OrderedDict()
        self._bytes = 0
        self._lock = threading.Lock()

    def _size_of(self, candidate):
        return 512 + (len(candidate.preview_bytes) if candidate.preview_bytes else 0)

    def _evict_locked(self, protect=None):
        while self._entries and (self._bytes > self.max_bytes or len(self._entries) > self.max_entries):
            old_id = next(iter(self._entries))
            if old_id == protect and len(self._entries) == 1:
                break
            old = self._entries.pop(old_id)
            self._bytes -= self._size_of(old)
            if old_id == protect:
                # put protected entry back at the most-recent end
                self._entries[old_id] = old
                self._bytes += self._size_of(old)
                break

    def add(self, candidate):
        size = self._size_of(candidate)
        if size > self.max_bytes:
            return False
        with self._lock:
            existing = self._entries.pop(candidate.id, None)
            if existing is not None:
                self._bytes -= self._size_of(existing)
            self._entries[candidate.id] = candidate
            self._bytes += size
            self._evict_locked(protect=candidate.id)
        return True

    def get(self, candidate_id, *, user_id, session_id, now):
        """Return ('ok', candidate) | ('expired', None) | ('missing', None)."""
        with self._lock:
            candidate = self._entries.get(candidate_id)
            if candidate is None:
                return 'missing', None
            if candidate.user_id != user_id or candidate.session_id != session_id:
                return 'missing', None
            if candidate.expires_at <= now:
                # Keep the expired tombstone in the bounded LRU so retries by
                # the owning session see 410; eviction replaces it naturally.
                self._entries.move_to_end(candidate_id)
                return 'expired', None
            self._entries.move_to_end(candidate_id)
            return 'ok', candidate

    def set_preview(self, candidate_id, data):
        with self._lock:
            candidate = self._entries.get(candidate_id)
            if candidate is None:
                return None
            if candidate.preview_bytes is not None:
                return candidate
            updated = replace(candidate, preview_bytes=bytes(data))
            self._entries[candidate_id] = updated
            self._bytes += len(data)
            self._entries.move_to_end(candidate_id)
            self._evict_locked(protect=candidate_id)
            return updated

    def __len__(self):
        with self._lock:
            return len(self._entries)

    def byte_size(self):
        with self._lock:
            return self._bytes


class RateLimiter:
    def __init__(self, *, clock=time.monotonic, window=60.0):
        self._clock = clock
        self._window = float(window)
        self._hits = {}
        self._lock = threading.Lock()

    def check_and_hit(self, checks):
        now = self._clock()
        with self._lock:
            for key, limit, retry in checks:
                bucket = self._hits.setdefault(key, deque())
                while bucket and bucket[0] <= now - self._window:
                    bucket.popleft()
                if len(bucket) >= limit:
                    wait = max(1, min(60, int(bucket[0] + self._window - now) + 1))
                    raise CoverCommandError(429, 'cover_rate_limited', retry_after=wait)
            for key, limit, retry in checks:
                self._hits.setdefault(key, deque()).append(now)


# ---------------------------------------------------------------------------
# Orchestrator
# ---------------------------------------------------------------------------

def _map_provider_error(error):
    code = getattr(error, 'code', 'invalid_upstream')
    if code == 'rate_limited':
        return CoverCommandError(429, 'cover_rate_limited', retry_after=getattr(error, 'retry_after', None) or 60)
    if code == 'timeout':
        return CoverCommandError(504, 'cover_timeout')
    if code == 'invalid_upstream':
        return CoverCommandError(502, 'cover_invalid_upstream')
    if code == 'invalid_request':
        return CoverCommandError(400, 'cover_invalid')
    if code == 'provider_unavailable':
        return CoverCommandError(503, 'cover_provider_unavailable')
    if code == 'not_found':
        return CoverCommandError(404, 'cover_unavailable')
    return CoverCommandError(503, 'cover_unavailable')


class CoverCommands:
    def __init__(self, *, providers, cache=None, clock=time.monotonic, limiter=None,
                 client_factory=None, storage=None, images=None, db_factory=None,
                 mutation_fn=None):
        deps = _DEFAULT_DEPENDENCIES
        self.providers = providers
        self.cache = cache if cache is not None else CandidateCache()
        self.clock = clock
        self.limiter = limiter if limiter is not None else RateLimiter(clock=clock)
        self._client_factory = client_factory
        self.storage = storage if storage is not None else deps.get('storage')
        self.images = images if images is not None else deps.get('images')
        self._db = db_factory if db_factory is not None else deps.get('db')
        self._mutation = mutation_fn if mutation_fn is not None else deps.get('mutation')
        if self.storage is None or self.images is None or self._db is None or self._mutation is None:
            raise RuntimeError('CoverCommands dependencies are not configured')

    # ---- helpers ------------------------------------------------------
    def _candidate_from_item(self, item, *, user_id, session_id, workspace_id, target):
        candidate_id = secrets.token_hex(16)
        preview = item.get('credit')
        credit = safe_credit(preview)
        if credit is None:
            return None
        payload = {
            'preview_kind': item['preview_kind'],
            'preview_ref': item.get('preview_ref'),
            'preview': item.get('preview'),
            'master_kind': item['master_kind'],
            'master_ref': item.get('master_ref'),
            'master': item.get('master'),
            'download_location': item.get('download_location'),
        }
        return Candidate(
            id=candidate_id,
            user_id=user_id,
            session_id=session_id,
            workspace_id=workspace_id,
            provider=item['provider'],
            target=target,
            source_id=item['source_id'],
            label=item['label'],
            category=item['category'] if item['category'] in CATEGORIES else 'all',
            width=int(item['width']),
            height=int(item['height']),
            credit=credit,
            payload=payload,
            expires_at=self.clock() + CANDIDATE_TTL_SECONDS,
        )

    def _present_item(self, candidate):
        return {
            'candidate_id': candidate.id,
            'preview_path': f'/api/covers/preview/{candidate.id}',
            'width': candidate.width,
            'height': candidate.height,
            'label': candidate.label,
            'category': candidate.category,
            'credit': candidate.credit,
        }

    def _candidate_payload(self, candidate):
        payload = {
            'provider': candidate.provider,
            'source_id': candidate.source_id,
            'preview_kind': candidate.payload['preview_kind'],
            'preview_ref': candidate.payload.get('preview_ref'),
            'preview': candidate.payload.get('preview'),
            'master_kind': candidate.payload['master_kind'],
            'master_ref': candidate.payload.get('master_ref'),
            'master': candidate.payload.get('master'),
        }
        return payload

    def _session_id(self, scope):
        state = scope.state or {}
        return str(state.get('auth_session') or '')

    def _log(self, code, provider='none', started=None, size=None):
        duration = int((self.clock() - started) * 1000) if started is not None else 0
        bucket = 'none' if size is None else ('small' if size <= 64 * 1024 else ('medium' if size <= 512 * 1024 else 'large'))
        logger.info('cover_event code=%s provider=%s duration_ms=%d size_bucket=%s',
                    code, provider if provider in PROVIDER_IDS else 'unknown', duration, bucket)

    # ---- gallery/search ----------------------------------------------
    def _picker_workspace(self, scope, c, note_id=None):
        target = None
        if note_id is not None:
            nid = canonical_uuid(note_id)
            row = _require_note_write(c, scope, nid)
            workspace_id = str(row['workspace_id'])
            target = {'kind': 'note', 'id': nid}
        else:
            try:
                scope.can_create(c)
            except Exception:
                _http_error(403, 'cover_forbidden')
            workspace_id = scope.principal.workspace_id
        if not workspace_id:
            _http_error(403, 'cover_forbidden')
        return workspace_id, target

    def gallery(self, scope, session_id, *, category='all', page=1, lang='ko', note_id=None):
        if category not in ('all',) + CATEGORIES:
            _http_error(400, 'cover_invalid')
        if type(page) is not int or not 1 <= page <= 20:
            _http_error(400, 'cover_invalid')
        if lang not in ('ko', 'en'):
            _http_error(400, 'cover_invalid')
        with self._db() as c:
            scope.authenticate(c)
            workspace_id, target = self._picker_workspace(scope, c, note_id)
        result = self.providers.search('curated', '', category=category, page=page,
                                      lang=lang, user_key=scope.principal.user_id)
        items = []
        for item in result['items']:
            candidate = self._candidate_from_item(
                item, user_id=scope.principal.user_id, session_id=session_id,
                workspace_id=workspace_id, target=target)
            if candidate is None:
                continue
            if not self.cache.add(candidate):
                continue
            items.append(self._present_item(candidate))
        return {
            'providers': self.providers.availability(),
            'categories': list(CATEGORIES),
            'items': items,
            'has_more': bool(result['has_more']),
        }

    def search(self, scope, session_id, body):
        target = parse_target(body.get('target'))
        provider = body.get('provider')
        if provider not in PROVIDER_IDS:
            _http_error(400, 'cover_invalid')
        try:
            query = validate_search_query(body.get('q'))
        except ValueError:
            _http_error(400, 'cover_invalid')
        page = body.get('page', 1)
        if type(page) is not int or not 1 <= page <= 20:
            _http_error(400, 'cover_invalid')
        lang = body.get('lang', 'ko')
        if lang not in ('ko', 'en'):
            _http_error(400, 'cover_invalid')
        category = body.get('category', 'all')
        if category not in ('all',) + CATEGORIES:
            _http_error(400, 'cover_invalid')
        with self._db() as c:
            scope.authenticate(c)
            context = authorize_target_write(c, scope, target)
            workspace_id = context['workspace_id']
        scoped = scoped_scope(scope, workspace_id)
        if provider != 'curated':
            self.limiter.check_and_hit([
                (('search:user', scope.principal.user_id), 10, 60),
                (('search:ws', workspace_id), 30, 60),
            ])
        started = self.clock()
        try:
            result = self.providers.search(
                provider, query, category=category, page=page, lang=lang,
                user_key=scope.principal.user_id,
            )
        except CoverCommandError:
            raise
        except Exception as error:
            self._log(getattr(error, 'code', 'invalid_upstream'), provider, started)
            mapped = _map_provider_error(error)
            _http_error(mapped.status, mapped.code, mapped.retry_after)
        items = []
        for item in result['items']:
            candidate = self._candidate_from_item(
                item, user_id=scope.principal.user_id, session_id=session_id,
                workspace_id=workspace_id, target=target)
            if candidate is None:
                continue
            if not self.cache.add(candidate):
                continue
            items.append(self._present_item(candidate))
        self._log('ok', provider, started, sum(len(i['label']) for i in items))
        return {
            'providers': self.providers.availability(),
            'categories': list(CATEGORIES),
            'items': items,
            'has_more': bool(result['has_more']),
        }

    # ---- preview -----------------------------------------------------
    def preview(self, scope, session_id, candidate_id):
        if type(candidate_id) is not str or not _CANDIDATE_ID_RE.fullmatch(candidate_id):
            _http_error(404, 'cover_unavailable')
        user_id = scope.principal.user_id
        status, candidate = self.cache.get(
            candidate_id, user_id=user_id, session_id=session_id, now=self.clock())
        if status == 'expired':
            _http_error(410, 'cover_expired')
        if status != 'ok':
            _http_error(404, 'cover_unavailable')
        with self._db() as c:
            scope.authenticate(c)
            _authorize_candidate_context(scope, c, candidate)
        if candidate.preview_bytes is not None:
            return candidate.preview_bytes, 'image/webp'
        self.limiter.check_and_hit([
            (('preview:user', user_id), 60, 60),
            (('preview:ws', candidate.workspace_id), 180, 60),
        ])
        started = self.clock()
        payload = self._candidate_payload(candidate)
        try:
            if payload['preview_kind'] == 'bundled':
                raw = self.providers.fetch_preview(payload, user_key=user_id)
                if isinstance(raw, tuple):
                    raw = raw[0]
                if len(raw) > self.images.MAX_CARD_BYTES or not self.storage.is_webp(raw):
                    raise CoverCommandError(502, 'cover_invalid_upstream')
                normalized = bytes(raw)
            else:
                response = self.providers.fetch_preview(payload, user_key=user_id)
                raw, mime = response if isinstance(response, tuple) else (response, '')
                try:
                    normalized = self.images.validate_preview(raw, mime)['card']
                except self.images.CoverImageError:
                    raise CoverCommandError(502, 'cover_invalid_upstream') from None
        except CoverCommandError:
            raise
        except Exception as error:
            self._log(getattr(error, 'code', 'invalid_upstream'), candidate.provider, started)
            mapped = _map_provider_error(error)
            _http_error(mapped.status, mapped.code, mapped.retry_after)
        cached = self.cache.set_preview(candidate_id, normalized)
        if cached is None:
            _http_error(404, 'cover_unavailable')
        self._log('ok', candidate.provider, started, len(normalized))
        return normalized, 'image/webp'

    # ---- select ------------------------------------------------------
    def select(self, scope, session_id, body):
        target = parse_target(body.get('target'))
        candidate_id = body.get('candidate_id')
        if type(candidate_id) is not str or not _CANDIDATE_ID_RE.fullmatch(candidate_id):
            _http_error(400, 'cover_invalid')
        request_id = canonical_uuid(body.get('request_id'))
        user_id = scope.principal.user_id
        fingerprint = hashlib.sha256(
            (target_json(target) + '|' + candidate_id).encode('ascii')
        ).hexdigest()

        # Resolve target context and existing idempotent result first.
        with self._db() as c:
            scope.authenticate(c)
            context = authorize_target_write(c, scope, target)
            workspace_id = context['workspace_id']
            existing = c.execute(
                """SELECT * FROM cover_assets WHERE workspace_id=%s AND creator_id=%s
                     AND request_id=%s""",
                (workspace_id, user_id, request_id),
            ).fetchone()
        if existing is not None:
            return self._resolve_existing_select(scope, context, existing, fingerprint, target)
        status, candidate = self.cache.get(
            candidate_id, user_id=user_id, session_id=session_id, now=self.clock())
        if status == 'expired':
            _http_error(410, 'cover_expired')
        if status != 'ok':
            _http_error(404, 'cover_unavailable')
        if candidate.workspace_id != workspace_id:
            _http_error(404, 'cover_unavailable')
        if candidate.target is not None and candidate.target != target:
            _http_error(404, 'cover_unavailable')
        scoped = scoped_scope(scope, workspace_id)
        self.limiter.check_and_hit([
            (('select:user', user_id), 5, 60),
            (('select:ws', workspace_id), 15, 60),
        ])

        # Short transaction: reserve a pending row or join an existing request.
        with self._mutation(scoped, False) as c:
            context = authorize_target_write(c, scoped, target)
            if context['workspace_id'] != workspace_id:
                _http_error(404, 'cover_unavailable')
            row, created = cover_store.reserve_pending(
                c,
                workspace_id=workspace_id, user_id=user_id,
                request_id=request_id, request_fingerprint=fingerprint,
                target_kind=context['kind'], target_id=(
                    target['id'] if context['kind'] != 'draft' else target['nonce']),
                collection_id=context['collection_id'],
                provider=candidate.provider, source_id=candidate.source_id,
                title=candidate.label[:200], creator_name=candidate.credit['creator'][:200],
                credit=candidate.credit,
            )
            if not created:
                existing = row
                asset_row = None
            else:
                asset_row = row
        if existing is not None:
            return self._resolve_existing_select(scope, context, existing, fingerprint, target)
        asset_id = str(asset_row['id'])
        asset_hex = cover_store.asset_hex_for_id(asset_id)
        started = self.clock()
        try:
            banner, card, width, height = self._materialize(candidate, scope.principal.user_id)
            self._upload_two(workspace_id, asset_hex, banner, card, asset_id, user_id)
            with self._mutation(scoped, False) as c:
                fresh = authorize_target_write(c, scoped, target)
                if fresh['workspace_id'] != workspace_id:
                    _http_error(404, 'cover_unavailable')
                staged = cover_store.mark_staged(
                    c, asset_id=asset_id, workspace_id=workspace_id, creator_id=user_id,
                    banner_len=len(banner), card_len=len(card),
                    banner_sha256=self.storage.sha256_hex(banner),
                    card_sha256=self.storage.sha256_hex(card),
                    width=width, height=height,
                )
        except CoverCommandError as error:
            self._fail_asset(asset_id, workspace_id, user_id)
            self._log(error.code, candidate.provider, started)
            raise
        except CoverImageErrorMapping as error:
            self._fail_asset(asset_id, workspace_id, user_id)
            self._log(error.code, candidate.provider, started)
            _http_error(error.status, error.code, error.retry_after)
        except Exception as error:
            self._fail_asset(asset_id, workspace_id, user_id)
            self._log(getattr(error, 'code', 'invalid_upstream'), candidate.provider, started)
            mapped = _map_provider_error(error)
            _http_error(mapped.status, mapped.code, mapped.retry_after)
        self._log('ok', candidate.provider, started, len(banner) + len(card))
        return {
            'cover': 'cover:' + asset_hex,
            'credit': safe_credit(staged['credit']) or candidate.credit,
            'width': int(staged['width']),
            'height': int(staged['height']),
        }

    def _resolve_existing_select(self, scope, context, row, fingerprint, target):
        if row['request_fingerprint'] != fingerprint:
            _http_error(409, 'cover_conflict')
        # A concurrent identical request may still be materializing.
        attempts = 0
        while row['status'] == 'pending' and attempts < 250:
            time.sleep(0.02)
            attempts += 1
            with self._db() as c:
                row = c.execute(
                    'SELECT * FROM cover_assets WHERE workspace_id=%s AND creator_id=%s AND request_id=%s',
                    (row['workspace_id'], row['creator_id'], row['request_id']),
                ).fetchone()
                if row is None:
                    _http_error(409, 'cover_conflict')
        if row['status'] not in ('staged', 'attached'):
            _http_error(409, 'cover_conflict')
        with self._db() as c:
            scope.authenticate(c)
            fresh = authorize_target_write(c, scope, target)
            if fresh['workspace_id'] != str(row['workspace_id']):
                _http_error(404, 'cover_unavailable')
        return {
            'cover': cover_store.handle_for_id(row['id']),
            'credit': safe_credit(row['credit']) or {},
            'width': int(row['width']),
            'height': int(row['height']),
        }

    def _materialize(self, candidate, user_key):
        payload = self._candidate_payload(candidate)
        if payload['master_kind'] == 'bundled':
            banner = self.providers.bundled_variant(payload['master_ref'], 'banner')
            card = self.providers.bundled_variant(candidate.source_id, 'card')
            if not self.storage.is_webp(banner) or not self.storage.is_webp(card):
                raise CoverCommandError(502, 'cover_invalid_upstream')
            if len(banner) > self.storage.MAX_BANNER_BYTES or len(card) > self.storage.MAX_CARD_BYTES:
                raise CoverCommandError(502, 'cover_invalid_upstream')
            return banner, card, int(candidate.width), int(candidate.height)
        raw, mime = self.providers.fetch_master(payload, user_key=user_key)
        try:
            rendered = self.images.render_renditions(raw, mime, require_master=True)
        except self.images.CoverImageError:
            raise CoverImageErrorMapping(502, 'cover_invalid_upstream') from None
        return (rendered['banner'], rendered['card'],
                int(rendered['source_width']), int(rendered['source_height']))

    def _new_client(self):
        if self._client_factory is not None:
            return self._client_factory()
        return self.storage.make_client()

    def _upload_two(self, workspace_id, asset_hex, banner, card, asset_id, user_id):
        client = self._new_client()
        ledger = []
        try:
            self.storage.put_cover(client, workspace_id, asset_hex, 'banner', banner, ledger=ledger)
            self.storage.put_cover(client, workspace_id, asset_hex, 'card', card, ledger=ledger)
        except self.storage.CoverStorageError:
            raise CoverCommandError(503, 'cover_unavailable') from None
        except Exception:
            raise CoverCommandError(503, 'cover_unavailable') from None

    def _fail_asset(self, asset_id, workspace_id, user_id):
        """Mark a pending row deleting, then best-effort clean its unique objects."""
        try:
            with self._db() as c:
                cover_store.fail_pending(c, asset_id=asset_id, workspace_id=workspace_id, creator_id=user_id)
        except Exception:
            return
        try:
            self.cleanup_deleting(limit=5, asset_id=asset_id)
        except Exception:
            pass

    def cleanup_deleting(self, *, limit=100, asset_id=None):
        """Delete S3 bytes for rows already marked deleting, then drop rows on success."""
        with self._db() as c:
            if asset_id is not None:
                rows = [dict(r) for r in c.execute(
                    "SELECT * FROM cover_assets WHERE id=%s AND status='deleting'", (asset_id,)
                ).fetchall()]
            else:
                rows = cover_store.deleting_assets(c, limit=limit)
        if not rows:
            return 0
        client = self._new_client()
        removed = 0
        for row in rows:
            wid = str(row['workspace_id'])
            asset_hex = cover_store.asset_hex_for_id(row['id'])
            ok = True
            for size in ('banner', 'card'):
                try:
                    self.storage.delete_cover(client, wid, asset_hex, size)
                except self.storage.CoverStorageError:
                    ok = False
                except Exception:
                    ok = False
            if ok:
                with self._db() as c:
                    if cover_store.remove_deleted_row(c, row['id']):
                        removed += 1
        return removed

    # ---- resolve/media ----------------------------------------------
    def resolve(self, scope, entries):
        with self._db() as c:
            scope.authenticate(c)
            resolved = cover_store.resolve_entries(c, scope, entries)
        return {'entries': resolved}

    def media(self, scope, session_id, wid, kind, target_id, asset_hex, size):
        wid = canonical_uuid(wid)
        target_id = canonical_uuid(target_id)
        if kind not in ('note', 'item', 'draft') or size not in ('banner', 'card'):
            _http_error(404, 'cover_unavailable')
        if not isinstance(asset_hex, str) or not re.fullmatch(r'[0-9a-f]{32}', asset_hex):
            _http_error(404, 'cover_unavailable')
        self.limiter.check_and_hit([
            (('media:user', scope.principal.user_id), 600, 60),
            (('media:ws', wid), 1200, 60),
        ])
        with self._db() as c:
            scope.authenticate(c)
            asset = cover_store.load_media(c, scope, wid, kind, target_id, asset_hex)
            expected_sha = asset['banner_sha256'] if size == 'banner' else asset['card_sha256']
            max_bytes = self.storage.MAX_BANNER_BYTES if size == 'banner' else self.storage.MAX_CARD_BYTES
        client = self._new_client()
        try:
            data = self.storage.read_cover(
                client, wid, asset_hex, size, expected_sha, max_bytes,
            )
        except self.storage.CoverStorageError as error:
            self._log(error.code, kind)
            _http_error(404 if error.code in ('missing', 'invalid') else 503, 'cover_unavailable')
        # Recheck live binding/access after bounded storage I/O, before releasing bytes.
        with self._db() as c:
            scope.authenticate(c)
            cover_store.load_media(c, scope, wid, kind, target_id, asset_hex)
        return data, 'image/webp'

    # ---- reporting events -------------------------------------------
    def _provider_cooling_down(self, provider):
        providers = self.providers
        check = getattr(providers, 'is_cooling_down', None)
        if callable(check):
            try:
                if check(provider):
                    return True
            except Exception:
                pass
        remaining = getattr(providers, 'cooldown_remaining', None)
        if callable(remaining):
            try:
                value = remaining(provider)
            except Exception:
                return False
            return (not isinstance(value, bool) and isinstance(value, (int, float))
                    and value > 0)
        http = getattr(providers, 'http', None)
        check = getattr(http, 'cooldown_remaining', None)
        if callable(check):
            try:
                value = check(provider)
            except Exception:
                return False
            return (not isinstance(value, bool) and isinstance(value, (int, float))
                    and value > 0)
        return False

    @staticmethod
    def _is_local_cooldown_error(error):
        return (getattr(error, 'code', None) == 'rate_limited'
                and bool(getattr(error, 'local_cooldown', False)))

    def deliver_events(self, events):
        """Best-effort server-side Unsplash reporting after a committed binding."""
        settings = getattr(self.providers, 'settings', None)
        if settings is not None and not getattr(settings, 'unsplash_enabled', False):
            return
        deferred_providers = set()
        for event in events or ():
            if not event or event.get('provider') != 'unsplash':
                continue
            provider = event.get('provider')
            if provider in deferred_providers:
                continue
            event_id = event.get('id')
            if event_id is None:
                continue
            if self._provider_cooling_down(provider):
                # Local cooldown: defer without claiming or burning any attempts.
                deferred_providers.add(provider)
                continue
            try:
                with self._db() as c:
                    claimed = cover_store.claim_reporting_event(
                        c, event_id, max_attempts=REPORTING_MAX_ATTEMPTS)
            except Exception:
                continue
            if not claimed:
                continue
            claimed_attempts = int(claimed['attempts'])
            try:
                self.providers.report_download(event['source_id'], user_key='system')
            except Exception as error:
                try:
                    is_rate_limited = getattr(error, 'code', None) == 'rate_limited'
                    if is_rate_limited:
                        deferred_providers.add(provider)
                    if self._is_local_cooldown_error(error):
                        # Race with a newly triggered pre-send local cooldown:
                        # release the reserved attempt while preserving the fence.
                        with self._db() as c:
                            c.execute(
                                """UPDATE cover_reporting_events
                                          SET attempts=GREATEST(0, attempts - 1),
                                              updated=clock_timestamp()
                                    WHERE id=%s AND status='pending' AND attempts=%s""",
                                (event_id, claimed_attempts),
                            )
                    else:
                        next_status = ('failed' if claimed_attempts >= REPORTING_MAX_ATTEMPTS
                                       else 'pending')
                        with self._db() as c:
                            c.execute(
                                """UPDATE cover_reporting_events
                                          SET status=%s, updated=clock_timestamp()
                                    WHERE id=%s AND status='pending' AND attempts=%s""",
                                (next_status, event_id, claimed_attempts),
                            )
                except Exception:
                    pass
                continue
            try:
                with self._db() as c:
                    c.execute(
                        """UPDATE cover_reporting_events
                                  SET status='delivered', delivered=clock_timestamp(),
                                      updated=clock_timestamp()
                            WHERE id=%s AND status='pending' AND attempts=%s""",
                        (event_id, claimed_attempts),
                    )
            except Exception:
                pass


class CoverImageErrorMapping(Exception):
    def __init__(self, status, code, retry_after=None):
        self.status = status
        self.code = code
        self.retry_after = retry_after


# ---------------------------------------------------------------------------
# Process-wide default instance (injected/overridable in tests)
# ---------------------------------------------------------------------------

_DEFAULT_LOCK = threading.Lock()
_DEFAULT_COMMANDS = None
_DEFAULT_DEPENDENCIES = {}
_DEFAULT_FACTORY = None


def configure_default_dependencies(*, storage, images, db, mutation, factory):
    """Composition roots inject privileged modules before first use."""
    global _DEFAULT_FACTORY
    _DEFAULT_DEPENDENCIES.update({
        'storage': storage, 'images': images, 'db': db, 'mutation': mutation,
    })
    _DEFAULT_FACTORY = factory


def reset_default_commands():
    global _DEFAULT_COMMANDS
    with _DEFAULT_LOCK:
        _DEFAULT_COMMANDS = None


def get_default_commands():
    global _DEFAULT_COMMANDS
    if _DEFAULT_COMMANDS is None:
        with _DEFAULT_LOCK:
            if _DEFAULT_COMMANDS is None:
                if _DEFAULT_FACTORY is None:
                    raise RuntimeError('CoverCommands factory is not configured')
                _DEFAULT_COMMANDS = _DEFAULT_FACTORY()
    return _DEFAULT_COMMANDS


def deliver_events_safely(events):
    if not events:
        return
    try:
        get_default_commands().deliver_events(events)
    except Exception:
        pass
