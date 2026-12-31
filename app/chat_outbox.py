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

KNOWN_TOOL_NAMES = frozenset({
    'get_workspace_info', 'list_notes', 'read_note', 'search_notes',
    'get_graph_neighbors', 'get_backlinks', 'list_collections', 'extract_tasks',
    'get_page_tree', 'get_collection_schema', 'query_collection_items',
    'create_page', 'update_page', 'move_page', 'trash_page',
    'create_collection', 'add_collection_property', 'create_collection_item',
    'update_collection_item', 'delete_collection_item',
    'list_note_templates', 'get_note_template',
    'create_note_template', 'update_note_template', 'delete_note_template',
    'create_page_from_template',
    'hybrid_search', 'graph_neighbors', 'link_matcher', 'llm_synthesis',
    'tools_fallback', 'llm_fallback', 'reasoning', 'unknown_tool', 'tool_error',
})
STEP_KINDS = frozenset({
    'search', 'read', 'list', 'tree', 'graph', 'collection', 'tasks',
    'propose', 'reasoning', 'synth', 'fallback', 'error',
})
_TOOL_KINDS = {
    'search_notes': 'search', 'hybrid_search': 'search',
    'read_note': 'read',
    'list_notes': 'list', 'get_workspace_info': 'list',
    'get_page_tree': 'tree',
    'get_graph_neighbors': 'graph', 'get_backlinks': 'graph',
    'graph_neighbors': 'graph', 'link_matcher': 'graph',
    'list_collections': 'collection', 'get_collection_schema': 'collection',
    'query_collection_items': 'collection',
    'extract_tasks': 'tasks',
    'list_note_templates': 'list', 'get_note_template': 'read',
    'create_page': 'propose', 'update_page': 'propose', 'move_page': 'propose',
    'trash_page': 'propose', 'create_collection': 'propose', 'add_collection_property': 'propose',
    'create_collection_item': 'propose', 'update_collection_item': 'propose',
    'delete_collection_item': 'propose',
    'create_note_template': 'propose', 'update_note_template': 'propose',
    'delete_note_template': 'propose', 'create_page_from_template': 'propose',
    'reasoning': 'reasoning',
    'llm_synthesis': 'synth',
    'tools_fallback': 'fallback', 'llm_fallback': 'fallback',
    'unknown_tool': 'error', 'tool_error': 'error',
}
MAX_STEPS = 32
MAX_STEPS_BYTES = 12_288
MAX_CONCRETE_STEPS = 16
_STEP_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+')
# No leading word boundary: URLs directly adjoining non-ASCII text (e.g. 한글https://…) must match.
_STEP_URL_RE = re.compile(r'(?i)(?:[a-z][a-z0-9+.-]{1,15}://|www\.)[^\s<>"\']+')
# Unicode word boundaries let identifiers touching Hangul slip through; use explicit
# hex-class lookarounds so adjacency to non-ASCII text still redacts.
_STEP_UUID_RE = re.compile(
    r'(?i)(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])'
)
_STEP_HEX_RE = re.compile(r'(?i)(?<![0-9a-f])[0-9a-f]{24,}(?![0-9a-f])')
_STEP_OPAQUE_RE = re.compile(r'(?<![A-Za-z0-9])[A-Za-z0-9_-]{32,}={0,2}(?![A-Za-z0-9])')
_STEP_WHITESPACE_RE = re.compile(r'\s+')
_STEP_TARGET_RE = re.compile(r'^[\w .\-()]{1,80}$', re.UNICODE)
_STEP_READ_TARGET_RE = re.compile(r'^.{1,70} \(v[0-9]{1,10}\)$', re.UNICODE)
_SAFE_DETAIL_CODES = frozenset({
    'done', 'unavailable', 'timeout', 'quota', 'auth', 'request', 'model', 'effort',
    'incomplete', 'partial', 'provider', 'network', 'format', 'endpoint', 'bridge',
    'tool_limit_reached', 'budget_exhausted', 'invalid_arguments', 'not_allowed',
    'tool_unavailable', 'result_too_large', 'note_unavailable', 'anchor_restricted',
    'graph_too_large', 'limit_exceeded', 'ambiguous_path', 'duplicate_call',
    'mixed_batch', 'tools_unsupported',
    'empty', 'no_evidence', 'fallback', 'ok', 'error', 'draft', 'draft_response',
    'review required', '검토 대기', 'awaiting review', '초안', '초안 응답',
    '[REDACTED]', '',
})
_SAFE_DETAIL_TEXT = frozenset({
    'Tool-assisted response completed', '도구 기반 응답 완료',
    'Using enriched single-turn fallback', '단일 검색 폴백 사용',
    'Single-turn fallback response completed', '단일 턴 폴백 응답 완료',
    'RAG 근거 기반 생성 완료', 'Grounded response generated',
})
_DETAIL_GENERATED_RES = (
    re.compile(r'^[0-9]+$'),
    re.compile(r'^[0-9]+건\+?$'),
    re.compile(r'^[0-9]+건 (?:추출|추천)$'),
    re.compile(r'^[0-9]+개$'),
    re.compile(r'^[0-9]+ (?:note\(s\)\+?|citation\(s\)|task\(s\)|tasks found|suggested|linked pages|row\(s\)|edge\(s\)|hit\(s\)|link\(s\)|db\(s\)|field\(s\)|collection\(s\)|item\(s\)|template\(s\))$'),
    re.compile(r'^[0-9]+ hit\(s\) \(keyword fallback\)$'),
    re.compile(r'^(?:출처|결과|연결 문서) [0-9]+건$'),
    re.compile(r'^결과 [0-9]+건 \(키워드 폴백\)$'),
    re.compile(r'^v[0-9]{1,10}(?: \((?:truncated|잘림|empty|비어 있음)\))?$'),
    re.compile(r'^(?:draft|초안)(?: \((?:truncated|잘림)\))?$'),
)
_CONCRETE_TOOLS = KNOWN_TOOL_NAMES - frozenset({
    'reasoning', 'llm_synthesis', 'tools_fallback', 'llm_fallback',
    'unknown_tool', 'tool_error',
})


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


def _step_unsafe(value: str) -> bool:
    return bool(
        _STEP_CONTROL_RE.search(value)
        or _SECRET_RE.search(value)
        or _STEP_URL_RE.search(value)
        or _STEP_UUID_RE.search(value)
        or _STEP_HEX_RE.search(value)
        or _STEP_OPAQUE_RE.search(value)
    )


def _clean_step_text(value, limit: int):
    if not isinstance(value, str):
        return None
    text = _sanitize_text(value)
    text = _STEP_URL_RE.sub(' ', text)
    text = _STEP_UUID_RE.sub(' ', text)
    text = _STEP_HEX_RE.sub(' ', text)
    text = _STEP_OPAQUE_RE.sub(' ', text)
    text = _STEP_CONTROL_RE.sub(' ', text)
    text = _STEP_WHITESPACE_RE.sub(' ', text).strip()
    return text[:limit]


def _project_step_detail(raw: str) -> str:
    """Project legacy/free-form detail onto fixed codes or bounded generated text.

    Historic rows may contain arbitrary free text or credentials. Only known
    reason codes and generated count/version/status phrases are retained.
    """
    if not isinstance(raw, str):
        return ''
    if _SECRET_RE.search(raw):
        return '[REDACTED]'
    if (
        _STEP_CONTROL_RE.search(raw)
        or _STEP_URL_RE.search(raw)
        or _STEP_UUID_RE.search(raw)
        or _STEP_HEX_RE.search(raw)
        or _STEP_OPAQUE_RE.search(raw)
    ):
        return ''
    text = _STEP_WHITESPACE_RE.sub(' ', raw).strip()
    if text in _SAFE_DETAIL_CODES or text in _SAFE_DETAIL_TEXT:
        return text[:120]
    if any(pattern.fullmatch(text) for pattern in _DETAIL_GENERATED_RES):
        return text[:120]
    return ''


def _derive_step_kind(tool: str) -> str:
    return _TOOL_KINDS.get(tool, 'error')


def sanitize_steps(raw: list) -> list[dict]:
    """Normalize activity rows to the exact public wire contract.

    Pure function: no database, provider or app-module dependency. Redaction
    happens before truncation and every bound is in Unicode code points.
    """
    if not isinstance(raw, list):
        return []
    rows = []
    aggregate_overflow = False
    concrete = 0
    for item in raw:
        if not isinstance(item, dict):
            continue
        tool_raw = item.get('tool')
        label_raw = item.get('label')
        status_raw = item.get('status')
        detail_raw = item.get('detail')
        if not all(isinstance(value, str) for value in (tool_raw, label_raw, status_raw, detail_raw)):
            continue
        if status_raw not in ('done', 'running', 'error'):
            continue
        tool = tool_raw if tool_raw in KNOWN_TOOL_NAMES else 'unknown_tool'
        kind = _derive_step_kind(tool)
        label = _clean_step_text(label_raw, 80)
        detail = _project_step_detail(detail_raw)
        if label is None:
            continue
        if tool in _CONCRETE_TOOLS:
            if concrete >= MAX_CONCRETE_STEPS:
                aggregate_overflow = True
                continue
            concrete += 1
        row = {
            'tool': tool,
            'label': label,
            'status': status_raw,
            'detail': detail,
            'kind': kind,
        }
        target_raw = item.get('target')
        if (
            isinstance(target_raw, str)
            and target_raw
            and status_raw == 'done'
            and tool in ('search_notes', 'hybrid_search', 'list_notes', 'read_note')
            and not _step_unsafe(target_raw)
        ):
            if tool == 'read_note':
                match = re.fullmatch(r'(.*) \(v([0-9]{1,10})\)', target_raw)
                if match and match.group(1).strip():
                    title = (_clean_step_text(match.group(1), 60) or '').strip()
                    if title:
                        target = f'{title} (v{match.group(2)})'
                        if _STEP_READ_TARGET_RE.fullmatch(target) and len(target) <= 80:
                            row['target'] = target
            else:
                target = _clean_step_text(target_raw, 80)
                if target and _STEP_TARGET_RE.fullmatch(target):
                    row['target'] = target
        duration = item.get('duration_ms')
        if type(duration) is int and 0 <= duration <= 120_000:
            row['duration_ms'] = duration
        if tool == 'reasoning' and kind == 'reasoning':
            if rows and rows[-1]['tool'] == 'reasoning':
                continue
            summary_raw = item.get('summary')
            if isinstance(summary_raw, str) and not _step_unsafe(summary_raw):
                summary = _clean_step_text(summary_raw, 160)
                if summary:
                    row['summary'] = summary
        if item.get('partial') is True:
            row['partial'] = True
        rows.append(row)
    if aggregate_overflow:
        aggregate = {
            'tool': 'tool_error',
            'label': '도구 한도' if any(r['label'] and any('\uac00' <= ch <= '\ud7a3' for ch in r['label']) for r in rows) else 'Tool limit',
            'status': 'error',
            'detail': 'tool_limit_reached',
            'kind': 'error',
        }
        insert_at = len(rows)
        while insert_at > 0 and rows[insert_at - 1]['tool'] in ('llm_synthesis', 'tools_fallback', 'llm_fallback'):
            insert_at -= 1
        rows.insert(insert_at, aggregate)
    rows = _prune_steps(rows)
    return rows


def _steps_bytes(rows: list[dict]) -> int:
    return len(
        json.dumps(rows, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    )


def _prune_steps(rows: list[dict]) -> list[dict]:
    if not rows:
        return []
    terminal = {'llm_synthesis', 'tools_fallback', 'llm_fallback', 'tool_error'}
    # Keep up to 16 concrete calls; drop optional summaries first when over 32 rows.
    while len(rows) > MAX_STEPS:
        idx = next((i for i, row in enumerate(rows) if row['tool'] == 'reasoning'), None)
        if idx is None:
            break
        rows.pop(idx)
    while len(rows) > MAX_STEPS:
        removable = [
            i for i, row in enumerate(rows)
            if i != len(rows) - 1 and row['status'] != 'error' and row['tool'] not in terminal
        ]
        if not removable:
            removable = [i for i in range(len(rows) - 1) if rows[i]['status'] != 'error']
        if not removable:
            removable = [0]
        rows.pop(removable[0])
    if _steps_bytes(rows) <= MAX_STEPS_BYTES:
        return rows
    # Strip optional text fields from the end first.
    for optional in ('summary', 'target'):
        for row in rows:
            row.pop(optional, None)
        if _steps_bytes(rows) <= MAX_STEPS_BYTES:
            break
    while _steps_bytes(rows) > MAX_STEPS_BYTES and len(rows) > 1:
        removable = [
            i for i, row in enumerate(rows)
            if i != len(rows) - 1 and row['status'] != 'error' and row['tool'] not in terminal
        ]
        if not removable:
            removable = [i for i in range(len(rows) - 1) if rows[i]['status'] != 'error']
        if not removable:
            removable = [0]
        rows.pop(removable[0])
    while _steps_bytes(rows) > MAX_STEPS_BYTES and rows:
        # Required fields are already bounded; drop the oldest row to fit.
        if len(rows) == 1:
            row = rows[0]
            row['label'] = row['label'][:40]
            row['detail'] = row['detail'][:60]
            if _steps_bytes(rows) <= MAX_STEPS_BYTES:
                break
        rows.pop(0)
    return rows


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
        elif field == 'steps':
            if not isinstance(value, list):
                raise OutboxDataError('Invalid result field')
            out[field] = sanitize_steps(value)
        else:
            if not isinstance(value, list):
                raise OutboxDataError('Invalid result field')
            out[field] = _scrub(value)
    if out.get('source_truncated') and 'replace_allowed' in out:
        out['replace_allowed'] = False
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
    response = scrubbed.get('response')
    if isinstance(response, dict) and 'steps' in response:
        raw_steps = response.get('steps')
        if not isinstance(raw_steps, list):
            raise OutboxDataError('Invalid steps')
        response['steps'] = sanitize_steps(raw_steps)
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
