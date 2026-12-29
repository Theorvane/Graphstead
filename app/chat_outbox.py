"""Durable encrypted chat turn outbox and SQL-only helpers.

SQL owns the immutable turn and its outcome. Redis remains the visible chat
history store; this module never calls the provider or Redis.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import time
from dataclasses import dataclass
from uuid import UUID

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException

OUTBOX_VERSION = 1
MAX_PAYLOAD_BYTES = 262_144
MAX_SESSION_REV = 9_223_372_036_854_775_806  # bigint max - 1
VALID_SCOPES = frozenset({'workspace', 'note', 'graph', 'chat'})
ALLOWED_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')
ALLOWED_REQUEST_KEYS = frozenset({
    'session_id',
    'expected_session_rev',
    'turn_id',
    'prompt',
    'scope',
    'action',
    'note_id',
    'draft_title',
    'draft_body',
    'engine',
    'model',
    'reasoning_effort',
    'expected_config_id',
    'lang',
})
RESULT_FIELDS = (
    'mode',
    'source_truncated',
    'replace_allowed',
    'action',
    'steps',
    'answer',
    'insertable_markdown',
    'suggested_title',
    'citations',
    'suggested_links',
    'tasks',
)

_SECRET_RE = re.compile(
    r'(?:sk-[A-Za-z0-9_-]{16,}|enc:v1:[A-Za-z0-9_=+/-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}'
    r'|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}'
    r'|AIza[0-9A-Za-z_-]{20,}'
    r'|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+)',
    re.IGNORECASE,
)


class OutboxUnavailable(Exception):
    """Persistent outbox key is not configured or invalid."""


class OutboxCorrupt(Exception):
    """Encrypted outbox payload failed authentication or validation."""


class OutboxDataError(Exception):
    """Outbox payload cannot be safely persisted (missing/invalid provenance)."""


@dataclass(frozen=True)
class TurnKey:
    uid: str
    wid: str
    sid: str
    tid: str

    def __post_init__(self):
        for name in ('uid', 'wid', 'sid', 'tid'):
            value = getattr(self, name)
            canonical = _canon_uuid(value)
            if canonical != value:
                object.__setattr__(self, name, canonical)


def _canon_uuid(value) -> str:
    if isinstance(value, UUID):
        return str(value)
    if not isinstance(value, str):
        raise ValueError('Invalid UUID')
    s = value.strip().lower()
    if not s:
        raise ValueError('Invalid UUID')
    try:
        canonical = str(UUID(s))
    except (ValueError, AttributeError):
        raise ValueError('Invalid UUID') from None
    if s != canonical:
        raise ValueError('Invalid UUID')
    return canonical


def _normalize_uuid_value(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError('Invalid UUID')
    try:
        return str(UUID(value.strip()))
    except (ValueError, AttributeError):
        raise ValueError('Invalid UUID') from None


def _validate_rev(rev) -> int:
    if type(rev) is not int or rev < 1 or rev > MAX_SESSION_REV:
        raise ValueError('Invalid expected_session_rev')
    return rev


def request_hash(body: dict, sid: str, rev: int) -> bytes:
    """Stable SHA-256 binding of the request fields that affect a paid turn."""
    if not isinstance(body, dict):
        raise ValueError('Invalid agent request')
    sid = _canon_uuid(sid)
    rev = _validate_rev(rev)
    if not set(body.keys()).issubset(ALLOWED_REQUEST_KEYS):
        raise ValueError('Invalid agent request')
    if 'history' in body:
        raise ValueError('Cannot supply history with session_id')
    if 'session_id' in body:
        if not isinstance(body['session_id'], str) or _canon_uuid(body['session_id']) != sid:
            raise ValueError('Invalid session_id')
    if 'expected_session_rev' in body:
        if type(body['expected_session_rev']) is not int or body['expected_session_rev'] != rev:
            raise ValueError('Invalid expected_session_rev')
    if 'turn_id' in body and body['turn_id'] is not None:
        if not isinstance(body['turn_id'], str) or not body['turn_id'].strip():
            raise ValueError('Invalid turn_id')
        _canon_uuid(body['turn_id'])

    data = {'v': OUTBOX_VERSION, 'session_id': sid, 'expected_session_rev': rev}
    for field in (
        'prompt',
        'scope',
        'action',
        'note_id',
        'draft_title',
        'draft_body',
        'engine',
        'model',
        'reasoning_effort',
        'expected_config_id',
        'lang',
    ):
        if field not in body:
            continue
        value = body[field]
        if field == 'prompt':
            if value is not None and not isinstance(value, str):
                raise ValueError('Invalid prompt')
            data[field] = value
        elif field == 'scope':
            if value is not None:
                if not isinstance(value, str) or value not in VALID_SCOPES:
                    raise ValueError('Invalid scope')
            data[field] = value
        elif field == 'action':
            if value is not None and not isinstance(value, str):
                raise ValueError('Invalid action')
            data[field] = value
        elif field == 'note_id':
            data[field] = None if value is None else _normalize_uuid_value(value)
        elif field in ('draft_title', 'draft_body'):
            if value is None:
                data[field] = None
            elif not isinstance(value, str):
                raise ValueError('Invalid draft')
            else:
                data[field] = hashlib.sha256(value.encode('utf-8')).hexdigest()
        elif field == 'engine':
            if not isinstance(value, str) or value not in ('llm', 'local'):
                raise ValueError('Invalid agent engine')
            data[field] = value
        elif field == 'model':
            if value is not None and not isinstance(value, str):
                raise ValueError('Invalid model')
            data[field] = value
        elif field == 'reasoning_effort':
            if value is not None and (not isinstance(value, str) or value not in ALLOWED_EFFORTS):
                raise ValueError('Invalid reasoning_effort')
            data[field] = value
        elif field == 'expected_config_id':
            data[field] = None if value is None else _normalize_uuid_value(value)
        elif field == 'lang':
            if value is not None and not isinstance(value, str):
                raise ValueError('Invalid lang')
            data[field] = value
    encoded = json.dumps(
        data,
        sort_keys=True,
        ensure_ascii=False,
        separators=(',', ':'),
        allow_nan=False,
    ).encode('utf-8')
    return hashlib.sha256(encoded).digest()


def _fernet() -> Fernet:
    raw = os.environ.get('CHAT_OUTBOX_KEY', '').strip()
    if not raw:
        raise OutboxUnavailable()
    try:
        return Fernet(raw.encode('ascii'))
    except (ValueError, TypeError, UnicodeEncodeError):
        raise OutboxUnavailable() from None


def key_ready() -> bool:
    try:
        _fernet()
        return True
    except OutboxUnavailable:
        return False


def _sanitize_text(text: str) -> str:
    if not isinstance(text, str):
        return ''
    return _SECRET_RE.sub('[REDACTED]', text)


def _scrub(value):
    if isinstance(value, str):
        return _sanitize_text(value)
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            raise OutboxDataError('Non-finite number')
        return value
    if isinstance(value, list):
        return [_scrub(item) for item in value]
    if isinstance(value, tuple):
        return [_scrub(item) for item in value]
    if isinstance(value, dict):
        return {key: _scrub(item) for key, item in value.items()}
    raise OutboxDataError('Unsupported payload value')


def sanitize_result(result: dict) -> dict:
    if not isinstance(result, dict):
        raise OutboxDataError('Invalid result')
    out = {}
    for field in RESULT_FIELDS:
        if field not in result:
            continue
        value = result[field]
        if field in ('source_truncated', 'replace_allowed'):
            out[field] = bool(value)
        elif field in ('mode', 'action'):
            if not isinstance(value, str):
                raise OutboxDataError('Invalid result field')
            out[field] = _sanitize_text(value)
        elif field in ('answer', 'insertable_markdown', 'suggested_title'):
            if value is None:
                out[field] = ''
            elif not isinstance(value, str):
                raise OutboxDataError('Invalid result field')
            else:
                out[field] = _sanitize_text(value)
        else:
            if not isinstance(value, list):
                raise OutboxDataError('Invalid result field')
            out[field] = _scrub(value)
    return out


def _extract_auth(session_ctx: dict) -> dict:
    if not isinstance(session_ctx, dict):
        raise OutboxDataError('Invalid session context')
    scope = session_ctx.get('effective_scope', session_ctx.get('scope'))
    if not isinstance(scope, str) or scope not in VALID_SCOPES:
        raise OutboxDataError('Invalid scope')
    lang = session_ctx.get('lang', 'ko')
    if lang not in ('ko', 'en'):
        raise OutboxDataError('Invalid lang')
    anchor = session_ctx.get('anchor_note_id', session_ctx.get('anchor'))
    if anchor is not None:
        try:
            anchor = _canon_uuid(anchor)
        except ValueError:
            raise OutboxDataError('Invalid anchor') from None
    config_id = session_ctx.get('config_id')
    if config_id is not None:
        if isinstance(config_id, UUID):
            config_id = str(config_id)
        if not isinstance(config_id, str) or not config_id:
            raise OutboxDataError('Invalid config_id')
    desktop = session_ctx.get('desktop', False)
    if type(desktop) is not bool:
        raise OutboxDataError('Invalid desktop flag')
    model = session_ctx.get('model')
    if model is not None and (not isinstance(model, str) or not model):
        raise OutboxDataError('Invalid model')
    effort = session_ctx.get('reasoning_effort', session_ctx.get('effort'))
    if effort is not None and (not isinstance(effort, str) or not effort):
        raise OutboxDataError('Invalid reasoning effort')
    raw_sources = session_ctx.get('sources') or ()
    if isinstance(raw_sources, (str, bytes)) or not isinstance(raw_sources, (list, tuple, set, frozenset)):
        raise OutboxDataError('Invalid sources')
    try:
        sources = sorted({_canon_uuid(source) for source in raw_sources})
    except (ValueError, TypeError):
        raise OutboxDataError('Invalid sources') from None
    seed = session_ctx.get('graph_seed_id', session_ctx.get('graph_seed'))
    if seed is not None:
        try:
            seed = _canon_uuid(seed)
        except ValueError:
            raise OutboxDataError('Invalid graph seed') from None
    raw_frozen = session_ctx.get('graph_frozen_ids', session_ctx.get('graph_bounds'))
    if raw_frozen is None:
        frozen = None
    else:
        if isinstance(raw_frozen, (str, bytes)) or not isinstance(raw_frozen, (list, tuple, set, frozenset)):
            raise OutboxDataError('Invalid graph bounds')
        try:
            frozen = sorted({_canon_uuid(item) for item in raw_frozen})
        except (ValueError, TypeError):
            raise OutboxDataError('Invalid graph bounds') from None
    return {
        'scope': scope,
        'lang': lang,
        'anchor_note_id': anchor,
        'config_id': config_id,
        'desktop': desktop,
        'model': model,
        'reasoning_effort': effort,
        'sources': sources,
        'graph_seed_id': seed,
        'graph_frozen_ids': frozen,
    }


def _source_ids(raw) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or any(not isinstance(item, str) for item in raw):
        raise OutboxDataError('Invalid source provenance')
    try:
        return sorted({_canon_uuid(item) for item in raw})
    except (ValueError, TypeError):
        raise OutboxDataError('Invalid source provenance') from None


def _scrub_message_json(raw, key: TurnKey, allowed_sources: set[str]) -> str:
    if not isinstance(raw, str) or not raw:
        raise OutboxDataError('Invalid message payload')
    try:
        msg = json.loads(raw)
    except (ValueError, TypeError):
        raise OutboxDataError('Invalid message payload') from None
    if not isinstance(msg, dict):
        raise OutboxDataError('Invalid message payload')
    if msg.get('turn_id') != key.tid:
        raise OutboxDataError('Message turn mismatch')
    raw_source_ids = msg.get('source_ids')
    if not isinstance(raw_source_ids, list):
        raise OutboxDataError('Missing source provenance')
    source_ids = _source_ids(raw_source_ids)
    if not set(source_ids).issubset(allowed_sources):
        raise OutboxDataError('Unowned message source')
    if not isinstance(msg.get('content', ''), str):
        raise OutboxDataError('Invalid message content')
    scrubbed = _scrub(msg)
    return json.dumps(scrubbed, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _validate_emitted_ids(result: dict, allowed_sources: set[str], anchor: str | None, frozen: list[str] | None) -> None:
    allowed = set(allowed_sources)
    if anchor:
        allowed.add(anchor)
    if frozen:
        allowed.update(frozen)

    def check_id(value, *, allow_draft=False):
        if allow_draft and value == 'draft':
            return
        if not isinstance(value, str):
            raise OutboxDataError('Missing source id')
        try:
            canon = _canon_uuid(value)
        except ValueError:
            raise OutboxDataError('Invalid source id') from None
        if canon not in allowed:
            raise OutboxDataError('Unowned emitted source')

    for citation in result.get('citations') or []:
        if not isinstance(citation, dict):
            raise OutboxDataError('Invalid citation')
        check_id(citation.get('id'))
    for link in result.get('suggested_links') or []:
        if not isinstance(link, dict):
            raise OutboxDataError('Invalid suggested link')
        check_id(link.get('id'))
    for task in result.get('tasks') or []:
        if not isinstance(task, dict):
            raise OutboxDataError('Invalid task')
        check_id(task.get('note_id'), allow_draft=True)


def seal_turn(key: TurnKey, digest: bytes, staged: dict, result: dict, session_ctx: dict) -> bytes:
    if not isinstance(key, TurnKey):
        raise OutboxDataError('Invalid turn key')
    if not isinstance(digest, (bytes, bytearray)) or len(digest) != 32:
        raise OutboxDataError('Invalid request digest')
    digest = bytes(digest)
    if not isinstance(staged, dict):
        raise OutboxDataError('Invalid staged payload')
    auth = _extract_auth(session_ctx)
    safe_result = sanitize_result(result)

    expected_rev = staged.get(
        'expected_rev',
        session_ctx.get('expected_session_rev', session_ctx.get('expected_rev')),
    )
    try:
        expected_rev = _validate_rev(expected_rev)
    except ValueError:
        raise OutboxDataError('Invalid expected revision') from None

    staged_out = {}
    for field in ('turn_id', 'user_json', 'asst_json', 'pair_bytes', 'ts', 'now_ms', 'auto_title', 'title_sources_json'):
        if field not in staged:
            raise OutboxDataError('Incomplete staged payload')
        staged_out[field] = staged[field]
    try:
        staged_tid = _canon_uuid(staged_out['turn_id'])
    except ValueError:
        raise OutboxDataError('Invalid staged turn id') from None
    if staged_tid != key.tid:
        raise OutboxDataError('Staged turn mismatch')
    if not isinstance(staged_out['user_json'], str) or not isinstance(staged_out['asst_json'], str):
        raise OutboxDataError('Invalid staged messages')
    if type(staged_out['pair_bytes']) is not int or staged_out['pair_bytes'] < 0:
        raise OutboxDataError('Invalid pair bytes')
    if not isinstance(staged_out['ts'], str) or type(staged_out['now_ms']) is not int:
        raise OutboxDataError('Invalid staged metadata')
    if not isinstance(staged_out['auto_title'], str):
        raise OutboxDataError('Invalid auto title')
    staged_out['auto_title'] = _sanitize_text(staged_out['auto_title'])
    if not isinstance(staged_out['title_sources_json'], str):
        raise OutboxDataError('Invalid title sources')
    try:
        title_sources_raw = json.loads(staged_out['title_sources_json'])
    except (ValueError, TypeError):
        raise OutboxDataError('Invalid title sources') from None
    title_sources = _source_ids(title_sources_raw)
    declared_sources = set(auth['sources'])
    if not set(title_sources).issubset(declared_sources):
        raise OutboxDataError('Unowned title source')
    staged_out['user_json'] = _scrub_message_json(
        staged_out['user_json'], key, declared_sources
    )
    staged_out['asst_json'] = _scrub_message_json(
        staged_out['asst_json'], key, declared_sources
    )
    staged_out['pair_bytes'] = len(staged_out['user_json'].encode('utf-8')) + len(
        staged_out['asst_json'].encode('utf-8')
    )
    _validate_emitted_ids(safe_result, declared_sources, auth['anchor_note_id'], auth['graph_frozen_ids'])

    payload = {
        **staged_out,
        'expected_rev': expected_rev,
        **auth,
        **safe_result,
    }
    envelope = {
        'v': OUTBOX_VERSION,
        'key': [key.uid, key.wid, key.sid, key.tid],
        'expected_rev': expected_rev,
        'digest': digest.hex(),
        'payload': payload,
    }
    raw = json.dumps(envelope, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    sealed = _fernet().encrypt(raw)
    if len(sealed) > MAX_PAYLOAD_BYTES:
        raise HTTPException(413, 'Agent response too large')
    return sealed


def open_turn(key: TurnKey, digest: bytes, ciphertext: bytes) -> dict:
    if not isinstance(key, TurnKey):
        raise OutboxDataError('Invalid turn key')
    if not isinstance(digest, (bytes, bytearray)) or len(digest) != 32:
        raise OutboxCorrupt()
    if not isinstance(ciphertext, (bytes, bytearray, memoryview)):
        raise OutboxCorrupt()
    try:
        raw = _fernet().decrypt(bytes(ciphertext))
    except InvalidToken:
        raise OutboxCorrupt() from None
    except ValueError:
        raise OutboxCorrupt() from None
    try:
        envelope = json.loads(raw.decode('utf-8'))
    except (ValueError, TypeError, UnicodeDecodeError):
        raise OutboxCorrupt() from None
    if not isinstance(envelope, dict) or envelope.get('v') != OUTBOX_VERSION:
        raise OutboxCorrupt()
    if envelope.get('key') != [key.uid, key.wid, key.sid, key.tid]:
        raise OutboxCorrupt()
    expected_rev = envelope.get('expected_rev')
    if type(expected_rev) is not int:
        raise OutboxCorrupt()
    digest_hex = envelope.get('digest')
    if not isinstance(digest_hex, str) or not hmac.compare_digest(digest_hex, bytes(digest).hex()):
        raise OutboxCorrupt()
    payload = envelope.get('payload')
    if not isinstance(payload, dict):
        raise OutboxCorrupt()
    if payload.get('turn_id') != key.tid or payload.get('expected_rev') != expected_rev:
        raise OutboxCorrupt()
    return payload


def lookup(c, key: TurnKey, rev: int):
    by_id = c.execute(
        """SELECT * FROM chat_turn_commits
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s""",
        (key.uid, key.wid, key.sid, key.tid),
    ).fetchone()
    by_rev = c.execute(
        """SELECT * FROM chat_turn_commits
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND expected_rev=%s
             AND status <> 'deleted'""",
        (key.uid, key.wid, key.sid, rev),
    ).fetchone()
    return by_id, by_rev


def insertion_lock(c, sid: str) -> None:
    c.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended('chat:' || %s::text, 0))",
        (_canon_uuid(sid),),
    )


def has_deletion_marker(c, uid: str, wid: str, sid: str) -> bool:
    row = c.execute(
        """SELECT 1 FROM chat_session_deletions
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s""",
        (uid, wid, sid),
    ).fetchone()
    return row is not None


def insert_or_load(c, key: TurnKey, rev: int, digest: bytes, sealed: bytes):
    if not isinstance(digest, (bytes, bytearray)) or len(digest) != 32:
        raise OutboxDataError('Invalid request digest')
    if not isinstance(sealed, (bytes, bytearray)) or not sealed or len(sealed) > MAX_PAYLOAD_BYTES:
        raise OutboxDataError('Invalid sealed payload')
    insertion_lock(c, key.sid)
    if has_deletion_marker(c, key.uid, key.wid, key.sid):
        by_id, by_rev = lookup(c, key, rev)
        return by_id or by_rev
    row = c.execute(
        """INSERT INTO chat_turn_commits(
             turn_id, user_id, workspace_id, session_id, expected_rev, committed_rev,
             request_hash, payload, status, settled_at
           ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'pending_projection', NULL)
           ON CONFLICT DO NOTHING
           RETURNING *""",
        (key.tid, key.uid, key.wid, key.sid, rev, rev + 1, bytes(digest), bytes(sealed)),
    ).fetchone()
    if row is not None:
        row = dict(row)
        row['_inserted'] = True
        return row
    by_id, by_rev = lookup(c, key, rev)
    return by_id or by_rev


def settle(c, key: TurnKey, digest: bytes) -> bool:
    if not isinstance(digest, (bytes, bytearray)) or len(digest) != 32:
        return False
    digest = bytes(digest)
    updated = c.execute(
        """UPDATE chat_turn_commits
           SET status='projected', settled_at=clock_timestamp()
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s
             AND request_hash=%s AND status='pending_projection'
           RETURNING committed_rev""",
        (key.uid, key.wid, key.sid, key.tid, digest),
    ).fetchone()
    if updated is not None:
        return True
    existing = c.execute(
        """SELECT status, request_hash FROM chat_turn_commits
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s""",
        (key.uid, key.wid, key.sid, key.tid),
    ).fetchone()
    if existing and existing['status'] == 'projected' and existing.get('request_hash') is not None:
        stored = existing['request_hash']
        if isinstance(stored, memoryview):
            stored = stored.tobytes()
        if isinstance(stored, (bytes, bytearray)) and hmac.compare_digest(bytes(stored), digest):
            return True
    return False


def mark_deleted(c, uid: str, wid: str, sid: str) -> None:
    uid = _canon_uuid(uid)
    wid = _canon_uuid(wid)
    sid = _canon_uuid(sid)
    insertion_lock(c, sid)
    c.execute(
        """INSERT INTO chat_session_deletions(user_id, workspace_id, session_id, deleted_at)
           VALUES (%s, %s, %s, clock_timestamp())
           ON CONFLICT(user_id, workspace_id, session_id) DO NOTHING""",
        (uid, wid, sid),
    )
    c.execute(
        """UPDATE chat_turn_commits
           SET status='deleted', payload=NULL, settled_at=clock_timestamp()
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND status<>'deleted'""",
        (uid, wid, sid),
    )
    c.execute(
        """UPDATE agent_action_proposals
           SET status='cancelled', decided_at=clock_timestamp(), payload=NULL
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND status='pending'""",
        (uid, wid, sid),
    )


def pending_rows(c, uid: str, wid: str, sid: str):
    return c.execute(
        """SELECT * FROM chat_turn_commits
           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
             AND status='pending_projection'
           ORDER BY expected_rev, created_at""",
        (uid, wid, sid),
    ).fetchall()


def deleted_session_ids(c, uid: str, wid: str) -> set[str]:
    rows = c.execute(
        'SELECT session_id FROM chat_session_deletions WHERE user_id=%s AND workspace_id=%s',
        (uid, wid),
    ).fetchall()
    return {str(row['session_id']) for row in rows}


def prune(c, limit: int = 64, uid: str | None = None, wid: str | None = None) -> int:
    if type(limit) is not int or limit <= 0:
        return 0
    result = c.execute(
        """WITH expired AS (
             SELECT ctid FROM chat_turn_commits
             WHERE settled_at IS NOT NULL AND status IN ('projected','deleted','legacy')
               AND settled_at < clock_timestamp()-interval '30 days'
               AND (%s::uuid IS NULL OR user_id=%s::uuid)
               AND (%s::uuid IS NULL OR workspace_id=%s::uuid)
             ORDER BY settled_at LIMIT %s FOR UPDATE SKIP LOCKED
           )
           DELETE FROM chat_turn_commits t USING expired e WHERE t.ctid=e.ctid""",
        (uid, uid, wid, wid, min(limit, 64)),
    )
    return max(0, result.rowcount or 0)


def set_limits(c, end: float) -> None:
    remaining = math.floor(1000 * (end - time.monotonic()))
    if remaining <= 0:
        raise TimeoutError('agent_deadline')
    lock_ms = min(3000, remaining)
    statement_ms = min(4000, remaining)
    c.execute(f"SET LOCAL lock_timeout = '{int(lock_ms)}ms'")
    c.execute(f"SET LOCAL statement_timeout = '{int(statement_ms)}ms'")
