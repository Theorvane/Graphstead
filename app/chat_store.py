"""Redis-backed per-(user, workspace) agent chat sessions & message history."""
from datetime import datetime, timezone
import json
import os
import re
import secrets
import threading
import time
from uuid import UUID, uuid4

from cryptography.fernet import InvalidToken
from fastapi import HTTPException

from . import chat_outbox

try:
    import redis
    from redis.exceptions import RedisError
except ImportError:  # pragma: no cover - optional in bare unit test envs
    redis = None

    class RedisError(Exception):
        pass


MAX_SESSIONS = 50
MAX_MESSAGES = 200
MAX_SESSION_BYTES = 524_288
MAX_MESSAGE_BYTES = 32_768
MAX_TITLE_CHARS = 80
AUTO_TITLE_CHARS = 48
SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
LEASE_TTL_MS = 130_000
VALID_SCOPES = frozenset({'workspace', 'note', 'graph', 'chat'})

_SECRET_RE = re.compile(
    r'(?:sk-[A-Za-z0-9_-]{16,}|enc:v1:[A-Za-z0-9_=+/-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,})',
    re.IGNORECASE,
)
_ENCRYPTED_PREFIX = 'gsc1:'

_client_lock = threading.Lock()
_client = None


class ChatStoreError(Exception):
    """Sanitized chat storage failure (never carries credentials or payloads)."""


class ChatConflict(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class ChatNotFound(Exception):
    pass


def _canon_uuid(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError('Invalid identifier')
    s = value.strip().lower()
    parsed = UUID(s)
    canonical = str(parsed)
    if s != canonical:
        raise ValueError('Invalid canonical UUID')
    return canonical


def _validate_scope(scope: str) -> str:
    if not isinstance(scope, str) or scope not in VALID_SCOPES:
        raise ValueError('Invalid scope')
    return scope


def _sanitize_text(text: str, limit: int | None = None) -> str:
    if not isinstance(text, str):
        return ''
    cleaned = _SECRET_RE.sub('[REDACTED]', text)
    if limit is not None:
        cleaned = _truncate_utf8(cleaned, limit)
    return cleaned


def _truncate_utf8(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    return text[:max_chars]


def _truncate_bytes(text: str, max_bytes: int) -> tuple[str, bool]:
    encoded = text.encode('utf-8')
    if len(encoded) <= max_bytes:
        return text, False
    return encoded[:max_bytes].decode('utf-8', errors='ignore'), True


def _clean_title(title: str) -> str:
    s = re.sub(r'\s+', ' ', _sanitize_text(title)).strip()
    s = ''.join(ch for ch in s if ch.isprintable())
    return s[:MAX_TITLE_CHARS]


def _auto_title(prompt: str, lang: str = 'ko') -> str:
    s = re.sub(r'\s+', ' ', _sanitize_text(prompt)).strip()
    s = ''.join(ch for ch in s if ch.isprintable())
    if not s:
        return '새 대화' if lang == 'ko' else 'New chat'
    return s[:AUTO_TITLE_CHARS]


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_ms() -> int:
    return int(time.time() * 1000)


def _base_key(uid: str, wid: str) -> str:
    return f'gs:chat:{_canon_uuid(uid)}:{_canon_uuid(wid)}'


def _sessions_key(uid: str, wid: str) -> str:
    return f'{_base_key(uid, wid)}:sessions'


def _meta_key(uid: str, wid: str, sid: str) -> str:
    return f'{_base_key(uid, wid)}:s:{_canon_uuid(sid)}:meta'


def _msgs_key(uid: str, wid: str, sid: str) -> str:
    return f'{_base_key(uid, wid)}:s:{_canon_uuid(sid)}:msgs'


def _lease_key(uid: str, wid: str, sid: str) -> str:
    return f'{_base_key(uid, wid)}:s:{_canon_uuid(sid)}:lease'


def _stage_key(uid: str, wid: str, sid: str, turn_id: str) -> str:
    return f'{_base_key(uid, wid)}:s:{_canon_uuid(sid)}:stage:{_canon_uuid(turn_id)}'


STAGE_TTL_SECONDS = 180


def _get_client():
    global _client
    if _client is not None:
        return _client
    with _client_lock:
        if _client is not None:
            return _client
        if redis is None:
            raise ChatStoreError('chat_unavailable')
        host = os.environ.get('REDIS_HOST', '').strip()
        port_raw = os.environ.get('REDIS_PORT', '6379').strip()
        password = os.environ.get('REDIS_PASSWORD', '')
        if not host or not password:
            raise ChatStoreError('chat_unavailable')
        try:
            port = int(port_raw)
        except ValueError as exc:
            raise ChatStoreError('chat_unavailable') from exc
        _client = redis.Redis(
            host=host,
            port=port,
            password=password,
            decode_responses=False,
            socket_connect_timeout=0.5,
            socket_timeout=1.0,
            max_connections=12,
            retry_on_timeout=False,
        )
        return _client


def _set_client_for_tests(client):
    global _client
    with _client_lock:
        _client = client


def _b(val) -> str:
    return val.decode('utf-8') if isinstance(val, (bytes, bytearray)) else str(val)


def _encrypt_stored_text(text: str) -> str:
    if not isinstance(text, str):
        text = str(text)
    try:
        token = chat_outbox._fernet().encrypt(text.encode('utf-8')).decode('ascii')
    except chat_outbox.OutboxUnavailable as exc:
        raise ChatStoreError('chat_unavailable') from exc
    return _ENCRYPTED_PREFIX + token


def _decrypt_stored_text(value) -> str:
    if isinstance(value, (bytes, bytearray)):
        try:
            stored = value.decode('utf-8')
        except UnicodeDecodeError as exc:
            raise ChatStoreError('chat_unavailable') from exc
    elif isinstance(value, str):
        stored = value
    else:
        raise ChatStoreError('chat_unavailable')
    if not stored.startswith(_ENCRYPTED_PREFIX):
        return stored
    token = stored[len(_ENCRYPTED_PREFIX):]
    if not token:
        raise ChatStoreError('chat_unavailable')
    try:
        raw = chat_outbox._fernet().decrypt(token.encode('ascii'))
        return raw.decode('utf-8')
    except chat_outbox.OutboxUnavailable:
        raise ChatStoreError('chat_unavailable') from None
    except (InvalidToken, ValueError, UnicodeError):
        raise ChatStoreError('chat_unavailable') from None


def _public_meta(raw: dict) -> dict:
    return {
        'id': _b(raw[b'id']),
        'title': _b(raw[b'title']),
        'scope': _b(raw[b'scope']),
        'created_at': _b(raw[b'created_at']),
        'updated_at': _b(raw[b'updated_at']),
        'msg_count': int(raw[b'msg_count']),
        'rev': int(raw[b'rev']),
    }


def _parse_title_sources(raw_ts) -> list[str]:
    if raw_ts is None:
        raise ChatStoreError('chat_unavailable')
    try:
        decoded = raw_ts.decode('utf-8') if isinstance(raw_ts, (bytes, bytearray)) else str(raw_ts)
        parsed = json.loads(decoded)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc
    if not isinstance(parsed, list) or any(not isinstance(x, str) for x in parsed):
        raise ChatStoreError('chat_unavailable')
    return parsed


def _meta_from_hash(h: dict) -> dict | None:
    if not h:
        return None
    norm = {k if isinstance(k, bytes) else k.encode('utf-8'): v for k, v in h.items()}
    required = (b'id', b'title', b'scope', b'created_at', b'updated_at', b'msg_count', b'rev')
    if any(k not in norm for k in required):
        return None
    title = _decrypt_stored_text(norm[b'title'])
    norm[b'title'] = title.encode('utf-8')
    return norm


_LUA_CREATE = """
local zkey, mkey = KEYS[1], KEYS[2]
local sid, title, auto_title, scope, ts, now_ms, ttl, max_sessions = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local existing = redis.call('ZRANGE', zkey, 0, -1)
local prefix = string.sub(mkey, 1, -string.len(sid) - 6)
local alive = 0
for _, esid in ipairs(existing) do
  if redis.call('EXISTS', prefix .. esid .. ':meta') == 1 then
    alive = alive + 1
  else
    redis.call('ZREM', zkey, esid)
  end
end
if alive >= max_sessions then
  return {'ERR', 'session_limit'}
end
redis.call('HSET', mkey, 'id', sid, 'title', title, 'auto_title', auto_title, 'scope', scope, 'created_at', ts, 'updated_at', ts, 'msg_count', 0, 'bytes', 0, 'rev', 1, 'title_sources', '[]')
redis.call('EXPIRE', mkey, ttl)
redis.call('ZADD', zkey, now_ms, sid)
redis.call('EXPIRE', zkey, ttl)
return {'OK'}
"""

_LUA_PATCH = """
local zkey, mkey, msgkey, lkey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local expected_rev, new_title, has_title, new_scope, has_scope, ts, now_ms, ttl, sid, lease_tok = tonumber(ARGV[1]), ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6], tonumber(ARGV[7]), tonumber(ARGV[8]), ARGV[9], ARGV[10]
if redis.call('GET', lkey) ~= lease_tok then
  return {'ERR', 'session_busy'}
end
if redis.call('EXISTS', mkey) == 0 then
  return {'ERR', 'not_found'}
end
local cur_rev = tonumber(redis.call('HGET', mkey, 'rev') or '0')
if cur_rev ~= expected_rev then
  return {'ERR', 'session_stale'}
end
if has_title == '1' then
  redis.call('HSET', mkey, 'title', new_title, 'auto_title', '0', 'title_sources', '[]')
end
if has_scope == '1' then
  redis.call('HSET', mkey, 'scope', new_scope)
end
local next_rev = cur_rev + 1
redis.call('HSET', mkey, 'updated_at', ts, 'rev', next_rev)
redis.call('EXPIRE', mkey, ttl)
if redis.call('EXISTS', msgkey) == 1 then
  redis.call('EXPIRE', msgkey, ttl)
end
redis.call('ZADD', zkey, now_ms, sid)
redis.call('EXPIRE', zkey, ttl)
return {'OK', tostring(next_rev)}
"""

_LUA_STAGE = """
local mkey, lkey, skey = KEYS[1], KEYS[2], KEYS[3]
local expected_rev, lease_tok, digest_hex, ttl = tonumber(ARGV[1]), ARGV[2], ARGV[3], tonumber(ARGV[4])
if redis.call('EXISTS', mkey) == 0 then
  return {'ERR', 'not_found'}
end
local cur_lease = redis.call('GET', lkey)
if not cur_lease or cur_lease ~= lease_tok then
  return {'ERR', 'session_busy'}
end
local cur_rev = tonumber(redis.call('HGET', mkey, 'rev') or '0')
if cur_rev ~= expected_rev then
  return {'ERR', 'session_stale'}
end
redis.call('SET', skey, digest_hex, 'EX', ttl)
return {'OK'}
"""

_LUA_COMMIT_STAGE = """
local zkey, mkey, msgkey, lkey, skey = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local sid, turn_id, expected_rev, lease_tok, user_json, asst_json, pair_bytes, ts, now_ms, ttl, max_msgs, max_bytes, set_auto, auto_title, title_sources =
  ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4], ARGV[5], ARGV[6], tonumber(ARGV[7]), ARGV[8], tonumber(ARGV[9]), tonumber(ARGV[10]), tonumber(ARGV[11]), tonumber(ARGV[12]), ARGV[13], ARGV[14], ARGV[15]
if redis.call('EXISTS', mkey) == 0 then
  redis.call('DEL', skey)
  return {'ERR', 'not_found'}
end
if redis.call('GET', lkey) ~= lease_tok then return {'ERR','session_busy'} end
local cur_rev=tonumber(redis.call('HGET', mkey, 'rev') or '0')
if redis.call('HGET', mkey, 'last_turn_id')==turn_id and cur_rev>=expected_rev+1 then
  redis.call('DEL',skey)
  return {'OK',tostring(cur_rev),redis.call('HGET', mkey, 'msg_count') or '0'}
end
if cur_rev~=expected_rev then return {'ERR','session_stale'} end
redis.call('RPUSH', msgkey, user_json, asst_json)
local count = redis.call('LLEN', msgkey)
local total_bytes = tonumber(redis.call('HGET', mkey, 'bytes') or '0') + pair_bytes
while (count > max_msgs or total_bytes > max_bytes) and count > 2 do
  local a = redis.call('LPOP', msgkey)
  local b = redis.call('LPOP', msgkey)
  count = count - 2
  total_bytes = total_bytes - (a and #a or 0) - (b and #b or 0)
end
if total_bytes < 0 then total_bytes = pair_bytes end
local prev_count = count - 2
if set_auto == '1' and prev_count == 0 and redis.call('HGET', mkey, 'auto_title') == '1' then
  redis.call('HSET', mkey, 'title', auto_title, 'auto_title', '0', 'title_sources', title_sources)
end
local next_rev = cur_rev + 1
redis.call('HSET', mkey, 'msg_count', count, 'bytes', total_bytes, 'updated_at', ts, 'rev', next_rev, 'last_turn_id', turn_id)
redis.call('EXPIRE', mkey, ttl)
redis.call('EXPIRE', msgkey, ttl)
redis.call('ZADD', zkey, now_ms, sid)
redis.call('EXPIRE', zkey, ttl)
redis.call('DEL', skey)
return {'OK', tostring(next_rev), tostring(count)}
"""

_LUA_APPEND = """
local zkey, mkey, msgkey, lkey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local sid, expected_rev, lease_tok, user_json, asst_json, pair_bytes, ts, now_ms, ttl, max_msgs, max_bytes, set_auto, auto_title, title_sources =
  ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5], tonumber(ARGV[6]), ARGV[7], tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10]), tonumber(ARGV[11]), ARGV[12], ARGV[13], ARGV[14]
if redis.call('EXISTS', mkey) == 0 then
  return {'ERR', 'not_found'}
end
local cur_lease = redis.call('GET', lkey)
if not cur_lease or cur_lease ~= lease_tok then
  return {'ERR', 'session_busy'}
end
local cur_rev = tonumber(redis.call('HGET', mkey, 'rev') or '0')
if cur_rev ~= expected_rev then
  return {'ERR', 'session_stale'}
end
redis.call('RPUSH', msgkey, user_json, asst_json)
local count = redis.call('LLEN', msgkey)
local total_bytes = tonumber(redis.call('HGET', mkey, 'bytes') or '0') + pair_bytes
while (count > max_msgs or total_bytes > max_bytes) and count > 2 do
  local a = redis.call('LPOP', msgkey)
  local b = redis.call('LPOP', msgkey)
  count = count - 2
  total_bytes = total_bytes - (a and #a or 0) - (b and #b or 0)
end
if total_bytes < 0 then total_bytes = pair_bytes end
local prev_count = count - 2
if set_auto == '1' and prev_count == 0 and redis.call('HGET', mkey, 'auto_title') == '1' then
  redis.call('HSET', mkey, 'title', auto_title, 'auto_title', '0', 'title_sources', title_sources)
end
local next_rev = cur_rev + 1
redis.call('HSET', mkey, 'msg_count', count, 'bytes', total_bytes, 'updated_at', ts, 'rev', next_rev)
redis.call('EXPIRE', mkey, ttl)
redis.call('EXPIRE', msgkey, ttl)
redis.call('ZADD', zkey, now_ms, sid)
redis.call('EXPIRE', zkey, ttl)
redis.call('DEL', lkey)
return {'OK', tostring(next_rev), tostring(count)}
"""

_LUA_DELETE = """
local zkey, mkey, msgkey, lkey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local sid = ARGV[1]
local existed = redis.call('EXISTS', mkey)
redis.call('DEL', mkey, msgkey, lkey)
redis.call('ZREM', zkey, sid)
if redis.call('ZCARD', zkey) == 0 then
  redis.call('DEL', zkey)
end
return existed
"""

_LUA_RELEASE_LEASE = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
"""


def _compact_response_summary(res: dict) -> dict:
    citations = []
    for c in (res.get('citations') or [])[:8]:
        if not isinstance(c, dict):
            continue
        citations.append({
            'id': str(c.get('id') or ''),
            'title': _sanitize_text(str(c.get('title') or ''), 120),
            'heading': _sanitize_text(str(c.get('heading') or ''), 120),
            'anchor': _sanitize_text(str(c.get('anchor') or ''), 120),
            'snippet': _sanitize_text(str(c.get('snippet') or ''), 320),
            'revision': int(c.get('revision') or 1),
        })
    raw_steps = res.get('steps')
    steps = chat_outbox.sanitize_steps(raw_steps if isinstance(raw_steps, list) else [])
    return {
        'action': str(res.get('action') or 'ask'),
        'mode': 'llm_rag' if res.get('mode') == 'llm_rag' else 'local_rag',
        'source_truncated': bool(res.get('source_truncated')),
        'citations': citations,
        'steps': steps,
    }


def _encode_msg(obj: dict) -> tuple[str, int]:
    encoded = json.dumps(obj, ensure_ascii=False, separators=(',', ':'))
    return encoded, len(encoded.encode('utf-8'))


def _tombstone(msg: dict) -> str:
    tomb = {
        'id': msg.get('id', ''),
        'turn_id': msg.get('turn_id', ''),
        'role': msg.get('role', 'assistant'),
        'content': '',
        'scope': msg.get('scope', 'workspace'),
        'created_at': msg.get('created_at', ''),
        'anchor_note_id': None,
        'source_ids': [],
        'config_id': None,
        'replayable': False,
        'truncated': True,
    }
    return json.dumps(tomb, ensure_ascii=False, separators=(',', ':'))


def _fit_message_json(msg: dict, *, force_non_replayable: bool = False) -> tuple[str, bool]:
    """Serialize msg strictly within MAX_MESSAGE_BYTES after JSON escaping."""
    work = dict(msg)
    if force_non_replayable:
        work['replayable'] = False
    encoded, byte_len = _encode_msg(work)
    if byte_len <= MAX_MESSAGE_BYTES:
        return encoded, False

    slim = dict(work)
    if 'response' in slim and isinstance(slim['response'], dict):
        response = slim['response']
        base_response = {
            'action': response.get('action', 'ask'),
            'mode': response.get('mode', 'local_rag'),
            'source_truncated': bool(response.get('source_truncated')),
            'citations': response.get('citations', [])[:4],
        }
        raw_steps = response.get('steps')
        steps = chat_outbox.sanitize_steps(raw_steps if isinstance(raw_steps, list) else [])
        steps = [{k: v for k, v in row.items() if k not in ('summary', 'target')} for row in steps]
        slim['response'] = {**base_response, 'steps': steps}
        encoded, byte_len = _encode_msg(slim)
        if byte_len <= MAX_MESSAGE_BYTES:
            return encoded, False
        while len(steps) > 1 and byte_len > MAX_MESSAGE_BYTES:
            idx = next((i for i, row in enumerate(steps[:-1]) if row.get('tool') == 'reasoning'), 0)
            steps.pop(idx)
            slim['response'] = {**base_response, 'steps': steps}
            encoded, byte_len = _encode_msg(slim)
        if byte_len > MAX_MESSAGE_BYTES:
            slim['response'] = {**base_response, 'steps': []}
            encoded, byte_len = _encode_msg(slim)
        if byte_len <= MAX_MESSAGE_BYTES:
            return encoded, False

    slim['truncated'] = True
    content = slim.get('content')
    if not isinstance(content, str):
        content = '' if content is None else str(content)

    _, empty_len = _encode_msg({**slim, 'content': ''})
    if empty_len > MAX_MESSAGE_BYTES and 'response' in slim:
        # Preserve full source_ids provenance before falling back to a tombstone.
        slim.pop('response', None)
        _, empty_len = _encode_msg({**slim, 'content': ''})
    if empty_len > MAX_MESSAGE_BYTES:
        return _tombstone(work), True

    lo, hi = 0, len(content)
    best_encoded, _ = _encode_msg({**slim, 'content': ''})
    while lo <= hi:
        mid = (lo + hi) // 2
        cand_encoded, cand_len = _encode_msg({**slim, 'content': content[:mid]})
        if cand_len <= MAX_MESSAGE_BYTES:
            best_encoded = cand_encoded
            lo = mid + 1
        else:
            hi = mid - 1
    return best_encoded, True


def list_sessions_with_sources(uid: str, wid: str) -> list[tuple[dict, list[str]]]:
    try:
        r = _get_client()
        zkey = _sessions_key(uid, wid)
        sids = r.zrevrange(zkey, 0, MAX_SESSIONS - 1)
        out: list[tuple[dict, list[str]]] = []
        stale = []
        pipe = r.pipeline(transaction=False)
        valid_sids = []
        for raw_sid in sids:
            sid = _b(raw_sid)
            try:
                sid = _canon_uuid(sid)
            except ValueError:
                stale.append(raw_sid)
                continue
            valid_sids.append((raw_sid, sid))
            pipe.hgetall(_meta_key(uid, wid, sid))
        hashes = pipe.execute() if valid_sids else []
        for (raw_sid, _sid), raw_hash in zip(valid_sids, hashes):
            meta = _meta_from_hash(raw_hash)
            if not meta:
                stale.append(raw_sid)
                continue
            title_sources = _parse_title_sources(meta.get(b'title_sources'))
            out.append((_public_meta(meta), title_sources))
        if stale:
            r.zrem(zkey, *stale)
        return out
    except ChatStoreError:
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def list_sessions(uid: str, wid: str) -> list[dict]:
    return [meta for meta, _sources in list_sessions_with_sources(uid, wid)]


def create_session(uid: str, wid: str, title: str | None = None, scope: str = 'workspace', lang: str = 'ko') -> dict:
    scope = _validate_scope(scope)
    sid = str(uuid4())
    clean = _clean_title(title) if title else ''
    auto_flag = '0' if clean else '1'
    final_title = clean if clean else ('새 대화' if lang == 'ko' else 'New chat')
    ts = _now_iso()
    now_ms = _now_ms()
    try:
        r = _get_client()
        res = r.eval(
            _LUA_CREATE,
            2,
            _sessions_key(uid, wid),
            _meta_key(uid, wid, sid),
            sid,
            _encrypt_stored_text(final_title),
            auto_flag,
            scope,
            ts,
            now_ms,
            SESSION_TTL_SECONDS,
            MAX_SESSIONS,
        )
        if not res or _b(res[0]) != 'OK':
            code = _b(res[1]) if (res and len(res) > 1) else 'chat_unavailable'
            if code == 'session_limit':
                raise ChatConflict('session_limit')
            raise ChatStoreError('chat_unavailable')
        return {
            'id': sid,
            'title': final_title,
            'scope': scope,
            'created_at': ts,
            'updated_at': ts,
            'msg_count': 0,
            'rev': 1,
        }
    except (ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def get_session(uid: str, wid: str, sid: str) -> tuple[dict, list[dict], list[str]]:
    """Return (public_meta, messages, title_source_ids)."""
    sid = _canon_uuid(sid)
    try:
        r = _get_client()
        pipe = r.pipeline(transaction=False)
        pipe.hgetall(_meta_key(uid, wid, sid))
        pipe.lrange(_msgs_key(uid, wid, sid), 0, -1)
        raw_hash, raw_msgs = pipe.execute()
        meta = _meta_from_hash(raw_hash)
        if not meta:
            raise ChatNotFound()
        expected_count = int(meta[b'msg_count'])
        if len(raw_msgs) != expected_count:
            raise ChatStoreError('chat_unavailable')
        msgs = []
        for item in raw_msgs:
            decoded = _decrypt_stored_text(item)
            parsed = json.loads(decoded)
            if not isinstance(parsed, dict) or 'role' not in parsed or 'id' not in parsed:
                raise ChatStoreError('chat_unavailable')
            msgs.append(parsed)
        title_sources = _parse_title_sources(meta.get(b'title_sources'))
        return _public_meta(meta), msgs, title_sources
    except (ChatNotFound, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def session_exists(uid: str, wid: str, sid: str) -> bool:
    sid = _canon_uuid(sid)
    try:
        r = _get_client()
        return bool(r.exists(_meta_key(uid, wid, sid)))
    except ChatStoreError:
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def existing_session_ids(uid: str, wid: str, sids: list[str]) -> set[str]:
    """Batch-check which session ids have live Redis metadata in one round-trip."""
    if not sids:
        return set()
    canonical = [_canon_uuid(sid) for sid in sids]
    try:
        r = _get_client()
        pipe = r.pipeline(transaction=False)
        for sid in canonical:
            pipe.exists(_meta_key(uid, wid, sid))
        results = pipe.execute()
        return {sid for sid, present in zip(canonical, results) if present}
    except ChatStoreError:
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def get_session_meta(uid: str, wid: str, sid: str) -> tuple[dict, list[str]]:
    sid = _canon_uuid(sid)
    try:
        r = _get_client()
        raw_hash = r.hgetall(_meta_key(uid, wid, sid))
        meta = _meta_from_hash(raw_hash)
        if not meta:
            raise ChatNotFound()
        title_sources = _parse_title_sources(meta.get(b'title_sources'))
        return _public_meta(meta), title_sources
    except (ChatNotFound, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def get_session_state(uid: str, wid: str, sid: str) -> tuple[dict, list[str], str]:
    """Return (public_meta, title_source_ids, last_turn_id) from Redis metadata."""
    sid = _canon_uuid(sid)
    try:
        r = _get_client()
        raw_hash = r.hgetall(_meta_key(uid, wid, sid))
        meta = _meta_from_hash(raw_hash)
        if not meta:
            raise ChatNotFound()
        title_sources = _parse_title_sources(meta.get(b'title_sources'))
        last_turn_id = ''
        raw_last = meta.get(b'last_turn_id')
        if raw_last is not None:
            try:
                last_turn_id = _canon_uuid(_b(raw_last))
            except ValueError:
                last_turn_id = ''
        return _public_meta(meta), title_sources, last_turn_id
    except (ChatNotFound, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def patch_session_with_sources(uid: str, wid: str, sid: str, expected_rev: int, title: str | None = None, scope: str | None = None, lease_token: str | None = None) -> tuple[dict, list[str]]:
    sid = _canon_uuid(sid)
    if not isinstance(lease_token, str) or not lease_token:
        raise ValueError('lease_token is required')
    if type(expected_rev) is not int or expected_rev < 1:
        raise ValueError('Invalid expected_rev')
    has_title = title is not None
    has_scope = scope is not None
    if not has_title and not has_scope:
        raise ValueError('Nothing to update')
    clean_t = ''
    if has_title:
        clean_t = _clean_title(title)
        if not clean_t:
            raise ValueError('Title cannot be empty')
    if has_scope:
        scope = _validate_scope(scope)
    ts = _now_iso()
    now_ms = _now_ms()
    try:
        r = _get_client()
        res = r.eval(
            _LUA_PATCH,
            4,
            _sessions_key(uid, wid),
            _meta_key(uid, wid, sid),
            _msgs_key(uid, wid, sid),
            _lease_key(uid, wid, sid),
            expected_rev,
            _encrypt_stored_text(clean_t) if has_title else '',
            '1' if has_title else '0',
            scope or '',
            '1' if has_scope else '0',
            ts,
            now_ms,
            SESSION_TTL_SECONDS,
            sid,
            lease_token,
        )
        if not res or _b(res[0]) != 'OK':
            code = _b(res[1]) if (res and len(res) > 1) else 'chat_unavailable'
            if code == 'not_found':
                raise ChatNotFound()
            if code == 'session_stale':
                raise ChatConflict('session_stale')
            raise ChatStoreError('chat_unavailable')
        meta, _, title_sources = get_session(uid, wid, sid)
        return meta, title_sources
    except (ChatNotFound, ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def patch_session(uid: str, wid: str, sid: str, expected_rev: int, title: str | None = None, scope: str | None = None, lease_token: str | None = None) -> dict:
    meta, _ = patch_session_with_sources(uid, wid, sid, expected_rev, title=title, scope=scope, lease_token=lease_token)
    return meta


def delete_session(uid: str, wid: str, sid: str) -> bool:
    sid = _canon_uuid(sid)
    try:
        r = _get_client()
        existed = r.eval(
            _LUA_DELETE,
            4,
            _sessions_key(uid, wid),
            _meta_key(uid, wid, sid),
            _msgs_key(uid, wid, sid),
            _lease_key(uid, wid, sid),
            sid,
        )
        return bool(existed)
    except ChatStoreError:
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def acquire_lease(uid: str, wid: str, sid: str) -> str:
    sid = _canon_uuid(sid)
    token = secrets.token_hex(16)
    try:
        r = _get_client()
        if not r.set(_lease_key(uid, wid, sid), token, nx=True, px=LEASE_TTL_MS):
            raise ChatConflict('session_busy')
        return token
    except (ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def release_lease(uid: str, wid: str, sid: str, token: str):
    try:
        r = _get_client()
        r.eval(_LUA_RELEASE_LEASE, 1, _lease_key(uid, wid, sid), token)
    except Exception:
        pass


def _build_pair_payload(
    *,
    turn_id: str,
    scope: str,
    user_prompt: str,
    assistant_res: dict,
    anchor_note_id: str | None,
    source_ids: list[str],
    config_id: str | None,
    lang: str = 'ko',
) -> dict:
    scope = _validate_scope(scope)
    ts = _now_iso()
    now_ms = _now_ms()
    unique_sources = sorted({str(s) for s in source_ids if s})
    user_msg = {
        'id': str(uuid4()),
        'turn_id': turn_id,
        'role': 'user',
        'content': _sanitize_text(user_prompt),
        'scope': scope,
        'created_at': ts,
        'anchor_note_id': anchor_note_id,
        'source_ids': unique_sources,
        'config_id': config_id,
        'replayable': True,
    }
    asst_msg = {
        'id': str(uuid4()),
        'turn_id': turn_id,
        'role': 'assistant',
        'content': _sanitize_text(str(assistant_res.get('answer') or '')),
        'scope': scope,
        'created_at': ts,
        'anchor_note_id': anchor_note_id,
        'source_ids': unique_sources,
        'config_id': config_id,
        'replayable': True,
        'response': _compact_response_summary(assistant_res),
    }
    user_json, u_tomb = _fit_message_json(user_msg)
    asst_json, a_tomb = _fit_message_json(asst_msg)
    if u_tomb or a_tomb:
        # Pair integrity: mark both non-replayable and re-fit against MAX_MESSAGE_BYTES.
        user_json, _ = _fit_message_json(user_msg, force_non_replayable=True)
        asst_json, _ = _fit_message_json(asst_msg, force_non_replayable=True)
    pair_bytes = len(user_json.encode('utf-8')) + len(asst_json.encode('utf-8'))
    return {
        'turn_id': turn_id,
        'user_json': user_json,
        'asst_json': asst_json,
        'pair_bytes': pair_bytes,
        'ts': ts,
        'now_ms': now_ms,
        'auto_title': _auto_title(user_prompt, lang),
        'title_sources_json': json.dumps(unique_sources, separators=(',', ':')),
    }


def stage_pair(
    uid: str,
    wid: str,
    sid: str,
    expected_rev: int,
    lease_token: str,
    *,
    turn_id: str,
    digest,
) -> None:
    """Stage only a digest invisibly and verify the current lease/revision."""
    sid = _canon_uuid(sid)
    turn_id = _canon_uuid(turn_id)
    if not isinstance(digest, (bytes, bytearray)) or len(digest) != 32:
        raise ValueError('Invalid digest')
    digest_hex = bytes(digest).hex()
    try:
        r = _get_client()
        res = r.eval(
            _LUA_STAGE,
            3,
            _meta_key(uid, wid, sid),
            _lease_key(uid, wid, sid),
            _stage_key(uid, wid, sid, turn_id),
            expected_rev,
            lease_token,
            digest_hex,
            STAGE_TTL_SECONDS,
        )
        if not res or _b(res[0]) != 'OK':
            code = _b(res[1]) if (res and len(res) > 1) else 'chat_unavailable'
            if code == 'not_found':
                raise ChatNotFound()
            if code in ('session_stale', 'session_busy'):
                raise ChatConflict(code)
            raise ChatStoreError('chat_unavailable')
    except (ChatNotFound, ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def discard_staged_pair(uid: str, wid: str, sid: str, turn_id: str):
    """Best-effort removal of an uncommitted staged digest."""
    try:
        r = _get_client()
        r.delete(_stage_key(uid, wid, sid, turn_id))
    except Exception:
        pass


def commit_staged_pair(
    uid: str,
    wid: str,
    sid: str,
    payload: dict,
    lease_token: str,
) -> tuple[dict, list[str], str]:
    """Idempotently project a SQL-committed payload to Redis outside POLICY_LOCK."""
    sid = _canon_uuid(sid)
    if not isinstance(payload, dict):
        raise ValueError('Invalid outbox payload')
    try:
        turn_id = _canon_uuid(payload['turn_id'])
        expected_rev = payload['expected_rev']
        if type(expected_rev) is not int or expected_rev < 1:
            raise ValueError('Invalid expected_rev')
        user_json = payload['user_json']
        asst_json = payload['asst_json']
        auto_title = payload['auto_title']
        title_sources_json = payload['title_sources_json']
        ts = payload['ts']
        now_ms = payload['now_ms']
        if not all(isinstance(v, str) for v in (user_json, asst_json, auto_title, title_sources_json, ts)):
            raise ValueError('Invalid outbox payload')
        if type(now_ms) is not int:
            raise ValueError('Invalid outbox payload')
    except (KeyError, TypeError) as exc:
        raise ValueError('Invalid outbox payload') from exc
    stored_user = _encrypt_stored_text(user_json)
    stored_asst = _encrypt_stored_text(asst_json)
    stored_auto_title = _encrypt_stored_text(auto_title)
    pair_bytes = len(stored_user.encode('utf-8')) + len(stored_asst.encode('utf-8'))
    try:
        r = _get_client()
        res = r.eval(
            _LUA_COMMIT_STAGE,
            5,
            _sessions_key(uid, wid),
            _meta_key(uid, wid, sid),
            _msgs_key(uid, wid, sid),
            _lease_key(uid, wid, sid),
            _stage_key(uid, wid, sid, turn_id),
            sid,
            turn_id,
            expected_rev,
            lease_token,
            stored_user,
            stored_asst,
            pair_bytes,
            ts,
            now_ms,
            SESSION_TTL_SECONDS,
            MAX_MESSAGES,
            MAX_SESSION_BYTES,
            '1',
            stored_auto_title,
            title_sources_json,
        )
        if not res or _b(res[0]) != 'OK':
            code = _b(res[1]) if (res and len(res) > 1) else 'chat_unavailable'
            if code == 'not_found':
                raise ChatNotFound()
            if code in ('session_stale', 'session_busy'):
                raise ChatConflict(code)
            raise ChatStoreError('chat_unavailable')
        meta, _, title_sources = get_session(uid, wid, sid)
        return meta, title_sources, turn_id
    except (ChatNotFound, ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def append_pair_with_sources(
    uid: str,
    wid: str,
    sid: str,
    expected_rev: int,
    lease_token: str,
    *,
    scope: str,
    user_prompt: str,
    assistant_res: dict,
    anchor_note_id: str | None,
    source_ids: list[str],
    config_id: str | None,
    lang: str = 'ko',
) -> tuple[dict, list[str], str]:
    """Atomically append (user, assistant) pair, rotate rev, release lease. Returns (public_meta, title_sources, turn_id)."""
    sid = _canon_uuid(sid)
    scope = _validate_scope(scope)
    turn_id = str(uuid4())
    ts = _now_iso()
    now_ms = _now_ms()
    unique_sources = sorted({str(s) for s in source_ids if s})
    user_msg = {
        'id': str(uuid4()),
        'turn_id': turn_id,
        'role': 'user',
        'content': _sanitize_text(user_prompt),
        'scope': scope,
        'created_at': ts,
        'anchor_note_id': anchor_note_id,
        'source_ids': unique_sources,
        'config_id': config_id,
        'replayable': True,
    }
    asst_msg = {
        'id': str(uuid4()),
        'turn_id': turn_id,
        'role': 'assistant',
        'content': _sanitize_text(str(assistant_res.get('answer') or '')),
        'scope': scope,
        'created_at': ts,
        'anchor_note_id': anchor_note_id,
        'source_ids': unique_sources,
        'config_id': config_id,
        'replayable': True,
        'response': _compact_response_summary(assistant_res),
    }
    user_json, u_tomb = _fit_message_json(user_msg)
    asst_json, a_tomb = _fit_message_json(asst_msg)
    if u_tomb or a_tomb:
        # Pair integrity: mark both non-replayable and re-fit against MAX_MESSAGE_BYTES.
        user_json, _ = _fit_message_json(user_msg, force_non_replayable=True)
        asst_json, _ = _fit_message_json(asst_msg, force_non_replayable=True)
    pair_bytes = len(user_json.encode('utf-8')) + len(asst_json.encode('utf-8'))
    auto_title = _auto_title(user_prompt, lang)
    title_sources_json = json.dumps(unique_sources, separators=(',', ':'))
    stored_user = _encrypt_stored_text(user_json)
    stored_asst = _encrypt_stored_text(asst_json)
    stored_auto_title = _encrypt_stored_text(auto_title)
    stored_pair_bytes = len(stored_user.encode('utf-8')) + len(stored_asst.encode('utf-8'))
    try:
        r = _get_client()
        res = r.eval(
            _LUA_APPEND,
            4,
            _sessions_key(uid, wid),
            _meta_key(uid, wid, sid),
            _msgs_key(uid, wid, sid),
            _lease_key(uid, wid, sid),
            sid,
            expected_rev,
            lease_token,
            stored_user,
            stored_asst,
            stored_pair_bytes,
            ts,
            now_ms,
            SESSION_TTL_SECONDS,
            MAX_MESSAGES,
            MAX_SESSION_BYTES,
            '1',
            stored_auto_title,
            title_sources_json,
        )
        if not res or _b(res[0]) != 'OK':
            code = _b(res[1]) if (res and len(res) > 1) else 'chat_unavailable'
            if code == 'not_found':
                raise ChatNotFound()
            if code in ('session_stale', 'session_busy'):
                raise ChatConflict(code)
            raise ChatStoreError('chat_unavailable')
        meta, _, title_sources = get_session(uid, wid, sid)
        return meta, title_sources, turn_id
    except (ChatNotFound, ChatConflict, ChatStoreError):
        raise
    except (RedisError, OSError, ValueError, TypeError) as exc:
        raise ChatStoreError('chat_unavailable') from exc


def append_pair(
    uid: str,
    wid: str,
    sid: str,
    expected_rev: int,
    lease_token: str,
    *,
    scope: str,
    user_prompt: str,
    assistant_res: dict,
    anchor_note_id: str | None,
    source_ids: list[str],
    config_id: str | None,
    lang: str = 'ko',
) -> tuple[dict, str]:
    """Atomically append (user, assistant) pair, rotate rev, release lease. Returns (public_meta, turn_id)."""
    meta, _title_sources, turn_id = append_pair_with_sources(
        uid,
        wid,
        sid,
        expected_rev,
        lease_token,
        scope=scope,
        user_prompt=user_prompt,
        assistant_res=assistant_res,
        anchor_note_id=anchor_note_id,
        source_ids=source_ids,
        config_id=config_id,
        lang=lang,
    )
    return meta, turn_id


def http_for_store_error(exc: Exception) -> HTTPException:
    if isinstance(exc, ChatNotFound):
        return HTTPException(404, 'Session not found')
    if isinstance(exc, ChatConflict):
        return HTTPException(409, exc.code)
    return HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'})
