"""Default-off meeting recording staging, diarization transport and sweeper.

Audio is staged as ordered AEAD-encrypted parts in private S3 objects. Raw
audio is destroyed on transcript commit, on Delete Now, on expiry, and on
terminal failure. Provider dispatch uses one fixed Deepgram batch target with
a pinned public IP, TLS verification, bounded streaming and no automatic retry
after the durable sending marker.
"""
from __future__ import annotations

import asyncio
import hashlib
import http.client
import ipaddress
import json
import logging
import math
import os
import re
import secrets
import socket
import ssl
import struct
import threading
import time
import uuid
from datetime import datetime, timezone

import psycopg
from botocore.config import Config
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from psycopg import errors as pg_errors
from psycopg.pq import TransactionStatus

from . import store
from .access import AccessScope, version
from .adoption_audience import live_audience
from .domain.access import Principal
from .domain.titles import title_ok
from .infra.storage import db, s3
from .llm.local_custody import (
    EncryptedSecret,
    LocalCustodyError,
    decrypt_secret,
    encrypt_secret,
    needs_key_rotation,
    rotate_secret,
    scrub_bytearray,
)
from .llm.security import EndpointAllowlist, EndpointRule, SecurityError, reject_redirect
from .workspace_api import mutation
from .workspace_migration import POLICY_LOCK

PROVIDER = 'deepgram_nova3_ko'
PROVIDER_HOST = 'api.deepgram.com'
PROVIDER_PATH = '/v1/listen'
PROVIDER_TARGET_DIARIZED = '/v1/listen?model=nova-3&language=ko&diarize_model=v2'
PROVIDER_TARGET_PLAIN = '/v1/listen?model=nova-3&language=ko'
MAX_PART_BYTES = 1024 * 1024
MAX_TOTAL_BYTES = 40 * 1024 * 1024
MAX_DURATION_MS = 120 * 60 * 1000
MAX_PARTS = 8192
MAX_JSON_BODY_BYTES = 16 * 1024
MAX_PROVIDER_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_TRANSCRIPT_BYTES = 512 * 1024
MAX_TURNS = 10000
AUDIO_RETENTION_HOURS = 24
DRAFT_RETENTION_DAYS = 7
CONSENT_VERSION = 1
LEASE_SECONDS = 60
MAX_ATTEMPTS = 5
PAUSE_GAP_MS = 1500
CONNECT_TIMEOUT_SECONDS = 5.0
READ_TIMEOUT_SECONDS = 30.0
PROVIDER_TIMEOUT_SECONDS = 600.0
UPLOAD_TIMEOUT_SECONDS = 30.0
FORMATS = {
    'webm': 'audio/webm',
    'ogg': 'audio/ogg',
    'mp4': 'audio/mp4',
    'wav': 'audio/wav',
}
_ORDINAL_RE = re.compile(r'^(0|[1-9][0-9]{0,4})$')
_HEX64_RE = re.compile(r'^[0-9a-f]{64}$')
_IDEMPOTENCY_RE = re.compile(r'^[A-Za-z0-9._:-]{1,128}$')
_SPEAKER_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,32}$')
_SETTINGS_FIELDS = (
    'enabled,provider,language,config_version,api_key_ciphertext,'
    'api_key_version,api_key_key_id,api_key_present,updated_at'
)
ADOPTION_SCHEMA = 'meeting-adoption-v1'
ADOPTION_AUDIENCE_SCHEMA = 'meeting-adoption-audience-v1'
ADOPTION_MCP_SCOPES = frozenset({'read', 'search', 'links'})
UNCERTAIN_COMMIT_SQLSTATES = frozenset({
    '08007', '40003', '57P01', '57P02', '57P03',
})
MAX_NOTE_BYTES = 262144
logger = logging.getLogger('graphstead.meetings')


class _IntegrityError(Exception):
    pass


class _RecordingChanged(Exception):
    pass


class _ProviderUncertain(Exception):
    pass


class _ProviderFailed(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


class _WorkerAborted(Exception):
    pass


class _SocketHolder:
    def __init__(self):
        self._lock = threading.Lock()
        self._sockets = []
        self._closed = False

    def add(self, sock):
        with self._lock:
            self._sockets.append(sock)
            closed = self._closed
        if closed:
            self._close_one(sock)

    @staticmethod
    def _close_one(sock):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            sock.close()
        except Exception:
            pass

    def close(self):
        with self._lock:
            sockets = self._sockets[:]
            self._sockets.clear()
            self._closed = True
        for sock in sockets:
            self._close_one(sock)


def _fail(status_code, detail):
    error = HTTPException(status_code, detail)
    try:
        raise error from None
    except HTTPException:
        error.__cause__ = None
        error.__context__ = None
        raise


def _custody_fail(exc):
    _fail(exc.status_code, exc.code)


def _utc_iso(value):
    if hasattr(value, 'astimezone'):
        return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    if isinstance(value, str) and value:
        return value
    return '1970-01-01T00:00:00Z'


def _utc_now():
    return datetime.now(timezone.utc)


def _future(value):
    return value is not None and value > _utc_now()


def _reject_json_constant(_value):
    raise ValueError('non-finite JSON constant')


def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON key')
        result[key] = value
    return result


async def _read_json_object(request: Request, *, allow_empty: bool = False) -> dict:
    if request.headers.get('content-encoding') is not None:
        _fail(400, 'meeting_request_invalid')
    raw = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            if len(raw) + len(chunk) > MAX_JSON_BODY_BYTES:
                _fail(400, 'meeting_request_invalid')
            raw.extend(chunk)
        if not raw:
            if allow_empty:
                return {}
            _fail(400, 'meeting_request_invalid')
        try:
            body = json.loads(
                raw.decode('utf-8'),
                parse_constant=_reject_json_constant,
                object_pairs_hook=_unique_json_object,
            )
        except (UnicodeDecodeError, ValueError, TypeError):
            _fail(400, 'meeting_request_invalid')
        if type(body) is not dict:
            _fail(400, 'meeting_request_invalid')
        return body
    finally:
        scrub_bytearray(raw)


def _env_enabled():
    return os.getenv('MEETING_RECORDING_ENABLED') == '1'


def _require_env_enabled():
    if not _env_enabled():
        _fail(404, 'meetings_disabled')


def _lock_shared(c):
    c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))


def _normalize_uuid(value, detail='meeting_not_found'):
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        _fail(404, detail)


def _require_note_id(value):
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        _fail(404, 'Note not found or outside permitted scope')


def _base_member(c, scope):
    scope.authenticate(c)
    scope.can_create(c)


def _live_note(c, scope, note_id):
    normalized = _require_note_id(note_id)
    try:
        scope.require(normalized, 'write', c)
    except HTTPException:
        _fail(404, 'Note not found or outside permitted scope')
    note = c.execute(
        'SELECT workspace_id,deleted FROM notes WHERE id=%s',
        (normalized,),
    ).fetchone()
    if (
        not note
        or note['deleted']
        or str(note['workspace_id']) != scope.principal.workspace_id
    ):
        _fail(404, 'Note not found or outside permitted scope')
    if c.execute(
        'SELECT 1 FROM collaboration_documents WHERE note_id=%s',
        (normalized,),
    ).fetchone():
        _fail(409, 'collaboration_required')
    return normalized


def _authorize_note(c, scope, nid):
    _base_member(c, scope)
    return _live_note(c, scope, nid)


def _recording_row(c, scope, mid, *, lock=False):
    _base_member(c, scope)
    rid = _normalize_uuid(mid, 'Meeting not found or outside permitted scope')
    sql = (
        'SELECT * FROM meeting_recordings WHERE workspace_id=%s AND id=%s'
        + (' FOR UPDATE' if lock else '')
    )
    row = c.execute(sql, (scope.principal.workspace_id, rid)).fetchone()
    if (
        not row
        or str(row['creator_id']) != scope.principal.user_id
    ):
        _fail(404, 'Meeting not found or outside permitted scope')
    _live_note(c, scope, row['note_id'])
    return row


def _get_settings(c, wid, *, lock=False):
    sql = (
        f'SELECT {_SETTINGS_FIELDS} FROM meeting_settings WHERE workspace_id=%s'
        + (' FOR UPDATE' if lock else '')
    )
    return c.execute(sql, (wid,)).fetchone()


def _valid_settings_row(row):
    return bool(
        row
        and row['provider'] == PROVIDER
        and row['language'] == 'ko'
        and row['api_key_present']
        and row['api_key_ciphertext']
        and row['api_key_key_id']
        and row['api_key_version'] is not None
        and int(row['config_version']) > 0
    )


def _require_enabled_settings(c, wid, *, lock=False):
    row = _get_settings(c, wid, lock=lock)
    if row is None or not row['enabled']:
        _fail(409, 'meetings_disabled')
    if not _valid_settings_row(row):
        _fail(409, 'meetings_unconfigured')
    return row


def _envelope_from_row(row):
    if row is None or not row['api_key_present']:
        return None
    if (
        not row['api_key_ciphertext']
        or not row['api_key_key_id']
        or row['api_key_version'] is None
    ):
        raise LocalCustodyError('llm_credential_unreadable')
    try:
        version = int(row['api_key_version'])
    except (TypeError, ValueError):
        raise LocalCustodyError('llm_credential_unreadable') from None
    return EncryptedSecret(
        key_id=row['api_key_key_id'],
        version=version,
        ciphertext=row['api_key_ciphertext'],
        updated_at=_utc_iso(row['updated_at']),
    )


def _settings_payload(
    enabled,
    config_version,
    present,
    version,
    readable,
    needs_rotation,
):
    return {
        'enabled': bool(enabled),
        'provider': PROVIDER,
        'language': 'ko',
        'config_version': config_version,
        'api_key_present': bool(present),
        'api_key_version': version,
        'api_key_readable': bool(readable),
        'needs_rotation': bool(needs_rotation),
    }


def _public_settings(row):
    if row is None:
        return _settings_payload(False, None, False, None, False, False)
    config_version = int(row['config_version']) if row['config_version'] is not None else None
    present = bool(row['api_key_present'])
    version = int(row['api_key_version']) if present and row['api_key_version'] is not None else None
    readable = False
    needs_rotation = False
    if present:
        try:
            envelope = _envelope_from_row(row)
            if envelope is not None:
                plaintext = decrypt_secret(envelope)
                try:
                    readable = True
                    try:
                        needs_rotation = bool(needs_key_rotation(envelope))
                    except LocalCustodyError:
                        needs_rotation = False
                finally:
                    scrub_bytearray(plaintext)
        except LocalCustodyError:
            readable = False
            needs_rotation = False
    return _settings_payload(
        row['enabled'],
        config_version,
        present,
        version,
        readable,
        needs_rotation,
    )


def _validate_settings_payload(body):
    allowed = {'enabled', 'api_key', 'clear_api_key'}
    if type(body) is not dict or set(body) - allowed or 'enabled' not in body:
        _fail(400, 'meeting_configuration_invalid')
    enabled = body['enabled']
    if type(enabled) is not bool:
        _fail(400, 'meeting_configuration_invalid')
    clear_api_key = body.get('clear_api_key', False)
    if type(clear_api_key) is not bool:
        _fail(400, 'meeting_configuration_invalid')
    api_key = body.get('api_key', None)
    if api_key is not None:
        if type(api_key) is not str:
            _fail(400, 'meeting_api_key_invalid')
        if not 1 <= len(api_key) <= 512:
            _fail(400, 'meeting_api_key_invalid')
        if not api_key.isascii() or any(not 0x21 <= ord(ch) <= 0x7E for ch in api_key):
            _fail(400, 'meeting_api_key_invalid')
    if clear_api_key and api_key is not None:
        _fail(400, 'meeting_configuration_invalid')
    return {
        'enabled': enabled,
        'clear_api_key': clear_api_key,
        'api_key': api_key,
    }


def _upsert_settings(c, values):
    c.execute(
        '''INSERT INTO meeting_settings(
             workspace_id,enabled,provider,language,config_version,
             api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,
             updated_at,updated_by
           ) VALUES(%s,%s,%s,'ko',%s,%s,%s,%s,%s,now(),%s)
           ON CONFLICT(workspace_id) DO UPDATE SET
             enabled=excluded.enabled,
             provider=excluded.provider,
             language=excluded.language,
             config_version=excluded.config_version,
             api_key_ciphertext=excluded.api_key_ciphertext,
             api_key_version=excluded.api_key_version,
             api_key_key_id=excluded.api_key_key_id,
             api_key_present=excluded.api_key_present,
             updated_at=now(),
             updated_by=excluded.updated_by''',
        values,
    )


def _apply_settings_update(c, scope, existing, parsed):
    wid = scope.principal.workspace_id
    user_id = scope.principal.user_id
    enabled = parsed['enabled']
    clear_api_key = parsed['clear_api_key']
    api_key = parsed['api_key']
    existing_key = bool(existing and existing['api_key_present'])
    next_config = 1 if existing is None else int(existing['config_version']) + 1

    if clear_api_key:
        if enabled:
            _fail(400, 'meeting_api_key_required')
        _upsert_settings(
            c,
            (wid, False, PROVIDER, next_config, '', None, '', False, user_id),
        )
        return _settings_payload(False, next_config, False, None, False, False)

    if api_key is not None:
        previous_version = 0
        if existing_key and existing['api_key_version'] is not None:
            try:
                previous_version = int(existing['api_key_version'])
            except (TypeError, ValueError):
                previous_version = 0
        key_bytes = bytearray(api_key.encode('ascii'))
        try:
            try:
                envelope = encrypt_secret(key_bytes, version=previous_version + 1)
            except LocalCustodyError as exc:
                _custody_fail(exc)
        finally:
            scrub_bytearray(key_bytes)
        _upsert_settings(
            c,
            (
                wid, enabled, PROVIDER, next_config,
                envelope.ciphertext, envelope.version, envelope.key_id, True,
                user_id,
            ),
        )
        return _settings_payload(
            enabled, next_config, True, envelope.version, True, False,
        )

    if existing_key:
        try:
            envelope = _envelope_from_row(existing)
            if envelope is None:
                raise LocalCustodyError('llm_credential_unreadable')
            plaintext = decrypt_secret(envelope)
            try:
                if needs_key_rotation(envelope):
                    envelope = rotate_secret(envelope)
            finally:
                scrub_bytearray(plaintext)
            ciphertext = envelope.ciphertext
            version = envelope.version
            key_id = envelope.key_id
            readable = True
        except LocalCustodyError as exc:
            if enabled:
                _custody_fail(exc)
            if (
                not existing['api_key_ciphertext']
                or existing['api_key_version'] is None
                or not existing['api_key_key_id']
            ):
                _custody_fail(exc)
            ciphertext = existing['api_key_ciphertext']
            version = existing['api_key_version']
            key_id = existing['api_key_key_id']
            readable = False
        _upsert_settings(
            c,
            (wid, enabled, PROVIDER, next_config, ciphertext, version, key_id, True, user_id),
        )
        return _settings_payload(
            enabled, next_config, True, int(version), readable, False,
        )

    if enabled:
        _fail(400, 'meeting_api_key_required')
    _upsert_settings(
        c,
        (wid, False, PROVIDER, next_config, '', None, '', False, user_id),
    )
    return _settings_payload(False, next_config, False, None, False, False)


def _recording_public(row):
    return {
        'id': str(row['id']),
        'workspace_id': str(row['workspace_id']),
        'note_id': str(row['note_id']),
        'state': row['state'],
        'format': row['format'],
        'diarize': bool(row['diarize']),
        'total_bytes': int(row['total_bytes']),
        'duration_ms': int(row['duration_ms']),
        'revision': int(row['revision']),
        'config_version': int(row['config_version']),
        'consent_version': int(row['consent_version']),
        'manifest_sha256': row['manifest_sha256'],
        'expires_at': _utc_iso(row['expires_at']),
        'draft_expires_at': _utc_iso(row['draft_expires_at']),
        'error_code': row['error_code'],
        'audio_present': bool(row['wrapped_audio_key']),
    }


def _part_ranges(ordinals):
    ranges = []
    for ordinal in sorted(ordinals):
        if ranges and ordinal == ranges[-1][1] + 1:
            ranges[-1][1] = ordinal
        else:
            ranges.append([ordinal, ordinal])
    return ranges


def _magic_matches(fmt, audio):
    if fmt == 'webm':
        return len(audio) >= 4 and bytes(audio[:4]) == b'\x1a\x45\xdf\xa3'
    if fmt == 'ogg':
        return len(audio) >= 4 and bytes(audio[:4]) == b'OggS'
    if fmt == 'mp4':
        return len(audio) >= 8 and bytes(audio[4:8]) == b'ftyp'
    if fmt == 'wav':
        return (
            len(audio) >= 12
            and bytes(audio[:4]) == b'RIFF'
            and bytes(audio[8:12]) == b'WAVE'
        )
    return False


def _part_aad(workspace_id, recording_id, ordinal):
    return (
        f'meeting-part-v1\0{workspace_id}\0{recording_id}\0{int(ordinal)}'
    ).encode('ascii')


def _part_object_key(workspace_id, recording_id, ordinal):
    return (
        f'meetings/{workspace_id}/{recording_id}/'
        f'{int(ordinal)}-{secrets.token_hex(16)}.bin'
    )


def _s3_get_bounded(client, key, max_bytes):
    response = client.get_object(Bucket='wiki', Key=key)
    body = response.get('Body')
    if body is None:
        raise _IntegrityError()
    data = bytearray()
    try:
        while True:
            chunk = body.read(65536)
            if not chunk:
                break
            if len(data) + len(chunk) > max_bytes:
                raise _IntegrityError()
            data.extend(chunk)
    finally:
        try:
            body.close()
        except Exception:
            pass
    return data


def _notify_cancel(c, row):
    # Delivered on commit across API/worker processes. Never broadcast a claim token.
    if row['claim_token']:
        digest = hashlib.sha256(str(row['claim_token']).encode()).hexdigest()
        c.execute("SELECT pg_notify('meeting_cancel', %s)", (digest,))


def _enqueue_parts_and_mark(c, row, reason):
    c.execute(
        '''SELECT meeting_queue_cleanup(object_key, workspace_id, %s, attached)
           FROM meeting_parts
           WHERE workspace_id=%s AND recording_id=%s AND cleanup_state<>'deleted' ''',
        (reason, row['workspace_id'], row['id']),
    )
    c.execute(
        '''UPDATE meeting_parts SET cleanup_state='pending_delete'
           WHERE workspace_id=%s AND recording_id=%s AND cleanup_state='active' ''',
        (row['workspace_id'], row['id']),
    )


def _canonical_sha256(value):
    encoded = json.dumps(
        value, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
    ).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def _escape_markdown_text(value):
    out = []
    for ch in value:
        code = ord(ch)
        if code < 0x20 or 0x7f <= code <= 0x9f or ch in '\u2028\u2029':
            out.append(' ')
        elif ch == '&':
            out.append('&amp;')
        elif ch == '<':
            out.append('&lt;')
        elif ch == '>':
            out.append('&gt;')
        elif ch == '"':
            out.append('&quot;')
        elif ch == "'":
            out.append('&#39;')
        elif ch in '\\`*_{}[]()#+-!|~$^=%:/':
            out.append('\\' + ch)
        else:
            out.append(ch)
    return ''.join(out)


def _default_speaker_label(speaker_id):
    if speaker_id.isdigit():
        return 'Speaker ' + str(int(speaker_id) + 1)
    return 'Speaker ' + speaker_id


def _format_clock(start_ms):
    total = max(0, int(start_ms) // 1000)
    hours = total // 3600
    minutes = (total // 60) % 60
    seconds = total % 60
    return f'{hours:02d}:{minutes:02d}:{seconds:02d}'


def _render_transcript(segments, labels, line_ending):
    if type(segments) is not list or type(labels) is not dict:
        _fail(409, 'meeting_transcript_invalid')
    if not segments:
        _fail(409, 'meeting_transcript_empty')
    if len(segments) > MAX_TURNS:
        _fail(409, 'meeting_transcript_invalid')
    lines = []
    for segment in segments:
        if type(segment) is not dict:
            _fail(409, 'meeting_transcript_invalid')
        speaker_id = segment.get('speaker_id')
        start_ms = segment.get('start_ms')
        end_ms = segment.get('end_ms')
        text = segment.get('text')
        if (
            type(speaker_id) is not str
            or not 1 <= len(speaker_id) <= 64
            or type(start_ms) is not int
            or isinstance(start_ms, bool)
            or type(end_ms) is not int
            or isinstance(end_ms, bool)
            or start_ms < 0
            or end_ms < start_ms
            or type(text) is not str
            or not text.strip()
        ):
            _fail(409, 'meeting_transcript_invalid')
        label = labels.get(speaker_id)
        escaped_label = ''
        if type(label) is str:
            escaped_label = _escape_markdown_text(label).strip()
        if not escaped_label:
            escaped_label = _escape_markdown_text(
                _default_speaker_label(speaker_id),
            )
        escaped_text = _escape_markdown_text(text).strip()
        if not escaped_text:
            _fail(409, 'meeting_transcript_invalid')
        lines.append(
            f'\\[{_format_clock(start_ms)}\\] '
            f'**{escaped_label}** '
            f'{escaped_text}'
        )
    return line_ending.join(lines)


def _append_transcript_body(body, markdown, line_ending):
    if not body:
        return markdown
    if body.endswith(line_ending * 2):
        separator = ''
    elif body.endswith(line_ending):
        separator = line_ending
    else:
        separator = line_ending * 2
    return body + separator + markdown


def _validate_adoption_request(body, *, commit):
    if type(body) is not dict:
        _fail(400, 'meeting_request_invalid')
    allowed = {
        'mode', 'target_note_id', 'expected_note_revision',
        'expected_recording_revision', 'title',
    }
    if commit:
        allowed |= {'proposal_digest', 'human_confirmed'}
    if set(body) - allowed:
        _fail(400, 'meeting_request_invalid')
    mode = body.get('mode')
    if type(mode) is not str or mode not in ('append', 'create'):
        _fail(400, 'meeting_request_invalid')
    expected_recording_revision = body.get('expected_recording_revision')
    if (
        type(expected_recording_revision) is not int
        or isinstance(expected_recording_revision, bool)
        or expected_recording_revision < 1
    ):
        _fail(400, 'meeting_request_invalid')
    if mode == 'append':
        raw_target = body.get('target_note_id')
        if type(raw_target) is not str:
            _fail(400, 'meeting_request_invalid')
        try:
            target_note_id = str(uuid.UUID(raw_target))
        except (ValueError, TypeError, AttributeError):
            _fail(400, 'meeting_request_invalid')
        expected_note_revision = body.get('expected_note_revision')
        if (
            type(expected_note_revision) is not int
            or isinstance(expected_note_revision, bool)
            or expected_note_revision < 1
        ):
            _fail(400, 'meeting_request_invalid')
        if 'title' in body:
            _fail(400, 'meeting_request_invalid')
        title = None
    else:
        if 'target_note_id' in body:
            _fail(400, 'meeting_request_invalid')
        if 'expected_note_revision' in body:
            _fail(400, 'meeting_request_invalid')
        raw_title = body.get('title')
        if type(raw_title) is not str:
            _fail(400, 'meeting_request_invalid')
        try:
            title = title_ok(raw_title)
        except (ValueError, TypeError):
            _fail(400, 'meeting_request_invalid')
        target_note_id = None
        expected_note_revision = None
    parsed = {
        'mode': mode,
        'target_note_id': target_note_id,
        'expected_note_revision': expected_note_revision,
        'expected_recording_revision': expected_recording_revision,
        'title': title,
    }
    if commit:
        human_confirmed = body.get('human_confirmed')
        if 'human_confirmed' not in body or human_confirmed is False:
            _fail(403, 'adoption_confirmation_required')
        if type(human_confirmed) is not bool or not human_confirmed:
            _fail(400, 'meeting_request_invalid')
        proposal_digest = body.get('proposal_digest')
        if type(proposal_digest) is not str or not _HEX64_RE.fullmatch(proposal_digest):
            _fail(400, 'meeting_request_invalid')
        parsed['proposal_digest'] = proposal_digest
    return parsed


def _workspace_live_owners(c, wid):
    return {
        str(row['user_id'])
        for row in c.execute(
            '''SELECT m.user_id FROM workspace_members m
               JOIN app_users u ON u.id=m.user_id
               WHERE m.workspace_id=%s AND m.role='owner' AND NOT u.disabled''',
            (wid,),
        ).fetchall()
    }


def _audience_snapshot(
    workspace_id, mode, target_note_id, restricted, readers, writers,
    grants, shares, channels, collaborative,
):
    public_read = any(
        channel.get('kind') == 'share_link'
        and channel.get('access_mode') == 'public_read'
        for channel in channels
    )
    has_share_links = any(
        channel.get('kind') == 'share_link' for channel in channels
    )
    has_direct_shares = bool(shares)
    has_grants = bool(grants)
    snapshot = {
        'schema_version': ADOPTION_AUDIENCE_SCHEMA,
        'workspace_id': workspace_id,
        'mode': mode,
        'target_note_id': target_note_id,
        'restricted': bool(restricted),
        'readers': sorted(readers),
        'writers': sorted(writers),
        'grants': [list(item) for item in grants],
        'shares': [list(item) for item in shares],
        'channels': channels,
        'public_read': public_read,
        'has_share_links': has_share_links,
        'has_direct_shares': has_direct_shares,
        'has_grants': has_grants,
        'collaborative': bool(collaborative),
    }
    return {
        'snapshot': snapshot,
        'digest': _canonical_sha256(snapshot),
        'target_readers': len(readers),
        'public_read': public_read,
        'restricted': bool(restricted),
        'has_share_links': has_share_links,
        'has_direct_shares': has_direct_shares,
        'has_grants': has_grants,
        'collaborative': bool(collaborative),
    }


def _planned_mcp_channels(c, wid, readers, new_note_id):
    rows = c.execute(
        '''SELECT t.id,t.workspace_id,t.issuer_id,t.scope_type,t.scopes,
                  t.note_ids,t.expires
           FROM mcp_tokens t
           JOIN app_users u ON u.id=t.issuer_id AND NOT u.disabled
           JOIN workspace_members m
             ON m.workspace_id=t.workspace_id AND m.user_id=t.issuer_id
           WHERE NOT t.revoked AND t.expires>now()
             AND t.workspace_id=%s
           ORDER BY t.id''',
        (wid,),
    ).fetchall()
    channels = []
    for row in rows:
        scope_type = row['scope_type']
        if scope_type not in ('workspace', 'notes'):
            continue
        issuer_id = str(row['issuer_id'])
        if issuer_id not in readers:
            continue
        scopes = row['scopes']
        if type(scopes) is not list or any(type(item) is not str for item in scopes):
            continue
        known_scopes = sorted({
            item for item in scopes if item in ADOPTION_MCP_SCOPES
        })
        if not known_scopes:
            continue
        note_allowlist = None
        if scope_type == 'workspace':
            covered = True
        else:
            raw_ids = row['note_ids']
            if type(raw_ids) is not list:
                continue
            # Normal note-scoped issuance requires an existing readable note;
            # psycopg returns uuid.UUID objects for uuid[], so normalize all
            # elements before comparing with the planned root ID.
            try:
                note_allowlist = sorted({
                    str(uuid.UUID(str(item).lower())) for item in raw_ids
                })
            except (ValueError, TypeError, AttributeError):
                continue
            planned_canonical = str(uuid.UUID(str(new_note_id).lower()))
            covered = bool(new_note_id and planned_canonical in note_allowlist)
        if not covered:
            continue
        channels.append({
            'kind': 'mcp_delegation',
            'token_id': str(row['id']),
            'token_workspace_id': str(row['workspace_id']),
            'issuer_id': issuer_id,
            'scope_type': scope_type,
            'role': 'viewer',
            'scopes': known_scopes,
            'note_allowlist': note_allowlist,
            'expires': _utc_iso(row['expires']),
        })
    return sorted(
        channels,
        key=lambda item: json.dumps(
            item, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
        ),
    )


def _target_audience(c, scope, target_note_id, note_row, collaborative):
    wid = scope.principal.workspace_id
    actor = scope.principal.user_id
    info = live_audience(c, wid, [target_note_id]).get(target_note_id) or {}
    readers = set(info.get('readers') or set())
    writers = set(info.get('writers') or set())
    channels = sorted(
        [dict(channel) for channel in (info.get('channels') or {}).values()],
        key=lambda item: json.dumps(
            item, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
        ),
    )
    grants = sorted(
        (str(row['subject_kind']), str(row['subject_id']))
        for row in c.execute(
            '''SELECT subject_kind,subject_id FROM note_grants
               WHERE note_id=%s ORDER BY subject_kind,subject_id''',
            (target_note_id,),
        ).fetchall()
    )
    shares = sorted(
        (str(row['user_id']), str(row['role']))
        for row in c.execute(
            '''SELECT user_id,role FROM note_shares
               WHERE note_id=%s ORDER BY user_id,role''',
            (target_note_id,),
        ).fetchall()
    )
    audience = _audience_snapshot(
        wid, 'append', target_note_id, note_row['restricted'],
        readers, writers, grants, shares, channels, collaborative,
    )
    owners = _workspace_live_owners(c, wid)
    allowed_grants = {('user', actor)}
    audience['broad'] = bool(
        not note_row['restricted']
        or audience['public_read']
        or audience['has_share_links']
        or audience['has_direct_shares']
        or any(
            channel.get('kind') == 'mcp_delegation' for channel in channels
        )
        or any(grant not in allowed_grants for grant in grants)
        or bool(readers - (owners | {actor}))
    )
    return audience


def _planned_audience(c, scope, new_note_id):
    wid = scope.principal.workspace_id
    actor = scope.principal.user_id
    owners = _workspace_live_owners(c, wid)
    readers = owners | {actor}
    grants = [('user', actor)]
    channels = _planned_mcp_channels(c, wid, readers, new_note_id)
    audience = _audience_snapshot(
        wid, 'create', None, True, readers, readers,
        grants, [], channels, False,
    )
    audience['broad'] = bool(any(
        channel.get('kind') == 'mcp_delegation' for channel in channels
    ))
    return audience


def _adoption_recording(c, scope, mid, lock_recording):
    try:
        scope.authenticate(c)
    except HTTPException:
        _fail(403, 'adoption_access_denied')
    try:
        scope.can_create(c)
    except HTTPException:
        _fail(403, 'adoption_access_denied')
    try:
        rid = str(uuid.UUID(str(mid)))
    except (ValueError, TypeError, AttributeError):
        _fail(404, 'Meeting not found or outside permitted scope')
    row = c.execute(
        '''SELECT * FROM meeting_recordings
           WHERE workspace_id=%s AND id=%s'''
        + (' FOR UPDATE' if lock_recording else ''),
        (scope.principal.workspace_id, rid),
    ).fetchone()
    if not row or str(row['creator_id']) != scope.principal.user_id:
        _fail(404, 'Meeting not found or outside permitted scope')
    parent_id = str(row['note_id'])
    try:
        scope.require(parent_id, 'write', c)
    except HTTPException:
        _fail(403, 'adoption_access_denied')
    parent = c.execute(
        'SELECT workspace_id,deleted FROM notes WHERE id=%s',
        (parent_id,),
    ).fetchone()
    if (
        not parent
        or parent['deleted']
        or str(parent['workspace_id']) != scope.principal.workspace_id
    ):
        _fail(403, 'adoption_access_denied')
    return row


def _collaborative_notes(c, note_ids):
    ids = sorted({str(nid) for nid in note_ids})
    if not ids:
        return set()
    rows = c.execute(
        '''SELECT note_id FROM collaboration_documents
           WHERE note_id=ANY(%s::uuid[])''',
        (ids,),
    ).fetchall()
    return {str(row['note_id']) for row in rows}


def _adoption_target(c, scope, target_note_id):
    try:
        scope.require(target_note_id, 'write', c)
    except HTTPException:
        _fail(403, 'adoption_access_denied')
    row = c.execute(
        '''SELECT id,title,body,rev,restricted,deleted,workspace_id
           FROM notes WHERE id=%s''',
        (target_note_id,),
    ).fetchone()
    if (
        not row
        or row['deleted']
        or str(row['workspace_id']) != scope.principal.workspace_id
    ):
        _fail(403, 'adoption_access_denied')
    return row


def _plan_adoption(
    c, scope, mid, parsed, *, lock_recording=False, new_note_id=None,
):
    wid = scope.principal.workspace_id
    actor = scope.principal.user_id
    recording = _adoption_recording(c, scope, mid, lock_recording)
    parent_id = str(recording['note_id'])
    mode = parsed['mode']
    target_row = None
    target_note_id = None
    if mode == 'append':
        target_note_id = parsed['target_note_id']
        target_row = _adoption_target(c, scope, target_note_id)
    collaborative = _collaborative_notes(
        c,
        (parent_id, target_note_id) if target_note_id else (parent_id,),
    )
    if parent_id in collaborative:
        _fail(409, 'collaboration_required')
    if target_note_id and target_note_id in collaborative:
        _fail(409, 'collaborative_target')
    _require_enabled_settings(c, wid)
    if recording['state'] != 'ready':
        _fail(409, 'meeting_not_ready')
    if not _future(recording['draft_expires_at']):
        _fail(409, 'meeting_draft_expired')
    if int(recording['revision']) != parsed['expected_recording_revision']:
        _fail(409, 'meeting_revision_conflict')
    if mode == 'append':
        if int(target_row['rev']) != parsed['expected_note_revision']:
            _fail(409, 'meeting_revision_conflict')
        audience = _target_audience(
            c, scope, target_note_id, target_row,
            target_note_id in collaborative,
        )
        if audience['broad']:
            _fail(409, 'audience_too_broad')
        target_body = target_row['body'] or ''
        line_ending = '\r\n' if '\r\n' in target_body else '\n'
        markdown = _render_transcript(
            recording['segments'], recording['speaker_labels'], line_ending,
        )
        body = _append_transcript_body(target_body, markdown, line_ending)
        title = target_row['title']
        expected_note_revision = parsed['expected_note_revision']
        planned_note_revision = expected_note_revision + 1
    else:
        if new_note_id is None:
            new_note_id = str(uuid.uuid4())
        audience = _planned_audience(c, scope, new_note_id)
        if audience['broad']:
            _fail(409, 'audience_too_broad')
        markdown = _render_transcript(
            recording['segments'], recording['speaker_labels'], '\n',
        )
        body = markdown
        title = parsed['title']
        expected_note_revision = None
        planned_note_revision = 1
    if len(body.encode('utf-8')) > MAX_NOTE_BYTES:
        _fail(413, 'meeting_too_large')
    rendered_sha256 = hashlib.sha256(markdown.encode('utf-8')).hexdigest()
    proposal_digest = _canonical_sha256({
        'schema': ADOPTION_SCHEMA,
        'workspace_id': wid,
        'actor_user_id': actor,
        'recording_id': str(recording['id']),
        'recording_revision': int(recording['revision']),
        'mode': mode,
        'target_note_id': target_note_id,
        'expected_note_revision': expected_note_revision,
        'title': title,
        'rendered_sha256': rendered_sha256,
        'audience_digest': audience['digest'],
    })
    if (
        'proposal_digest' in parsed
        and proposal_digest != parsed['proposal_digest']
    ):
        _fail(409, 'adoption_precondition_stale')
    return {
        'mode': mode,
        'workspace_id': wid,
        'recording_id': str(recording['id']),
        'recording_revision': int(recording['revision']),
        'target_note_id': target_note_id,
        'expected_note_revision': expected_note_revision,
        'title': title,
        'markdown': markdown,
        'rendered_sha256': rendered_sha256,
        'audience_digest': audience['digest'],
        'proposal_digest': proposal_digest,
        'target_readers': audience['target_readers'],
        'public_read': audience['public_read'],
        'restricted': audience['restricted'],
        'has_share_links': audience['has_share_links'],
        'has_direct_shares': audience['has_direct_shares'],
        'has_grants': audience['has_grants'],
        'collaborative': audience['collaborative'],
        'body': body,
        'planned_note_revision': planned_note_revision,
        'new_note_id': new_note_id if mode == 'create' else None,
    }


def _preview_payload(plan):
    return {
        'mode': plan['mode'],
        'workspace_id': plan['workspace_id'],
        'recording_id': plan['recording_id'],
        'recording_revision': plan['recording_revision'],
        'target_note_id': plan['target_note_id'],
        'expected_note_revision': plan['expected_note_revision'],
        'title': plan['title'],
        'markdown': plan['markdown'],
        'rendered_sha256': plan['rendered_sha256'],
        'audience_digest': plan['audience_digest'],
        'proposal_digest': plan['proposal_digest'],
        'target_readers': plan['target_readers'],
        'public_read': plan['public_read'],
        'restricted': plan['restricted'],
        'has_share_links': plan['has_share_links'],
        'has_direct_shares': plan['has_direct_shares'],
        'has_grants': plan['has_grants'],
        'collaborative': plan['collaborative'],
    }


def _preview_meeting_adoption(scope, mid, parsed):
    with db() as c:
        _lock_shared(c)
        plan = _plan_adoption(c, scope, mid, parsed)
    return _preview_payload(plan)


class _CleanupPersistenceError(Exception):
    pass


class _VersionCapturingS3:
    def __init__(self, inner, workspace_id):
        self._inner = inner
        self.workspace_id = workspace_id
        self.version_id = None
        self._obligated_keys = set()

    def put_object(self, **kwargs):
        key = kwargs.get('Key')
        if not isinstance(key, str) or not key:
            raise _CleanupPersistenceError()
        if key not in self._obligated_keys:
            if not _enqueue_note_cleanup(
                self.workspace_id, key, provisional=True,
            ):
                raise _CleanupPersistenceError()
            self._obligated_keys.add(key)
        response = self._inner.put_object(**kwargs)
        if isinstance(response, dict):
            version_id = response.get('VersionId')
            if isinstance(version_id, str) and version_id:
                self.version_id = version_id
        return response

    def __getattr__(self, name):
        return getattr(self._inner, name)


def _exact_key_version_ids(client, key):
    list_versions = getattr(client, 'list_object_versions', None)
    if list_versions is None:
        return None
    ids = []
    markers = {}
    seen = set()
    while True:
        page = list_versions(Bucket='wiki', Prefix=key, **markers)
        if not isinstance(page, dict):
            raise _IntegrityError()
        truncated = page.get('IsTruncated')
        if type(truncated) is not bool:
            raise _IntegrityError()
        for group in ('Versions', 'DeleteMarkers'):
            entries = page.get(group)
            if entries is None:
                entries = ()
            if not isinstance(entries, (list, tuple)):
                raise _IntegrityError()
            for entry in entries:
                if not isinstance(entry, dict):
                    raise _IntegrityError()
                entry_key = entry.get('Key')
                version_id = entry.get('VersionId')
                if (
                    type(entry_key) is not str or not entry_key
                    or type(version_id) is not str or not version_id
                ):
                    raise _IntegrityError()
                if entry_key != key:
                    continue
                ids.append(version_id)
        if truncated is False:
            return ids
        next_key = page.get('NextKeyMarker')
        next_version = page.get('NextVersionIdMarker')
        if (
            type(next_key) is not str or not next_key
            or type(next_version) is not str or not next_version
        ):
            raise _IntegrityError()
        cursor = (next_key, next_version)
        if cursor in seen:
            raise _IntegrityError()
        seen.add(cursor)
        markers = {'KeyMarker': next_key, 'VersionIdMarker': next_version}


def _enqueue_note_cleanup(workspace_id, key, *, provisional=False):
    # Reuse the existing durable meeting_cleanup_ledger queue without a schema
    # change. Adoption keys are unique one-shot notes/<note>/<rev>-<uuid>.md
    # objects; the sweeper lists every version under that exact key, verifies
    # it is absent from committed versions, and retries exact VersionId deletes.
    # Provisional rows for uncertain PUTs keep a 24-hour reconciliation window
    # matching the part cleanup flow so a late PUT cannot become an orphan.
    if (
        not workspace_id or not key
        or not key.startswith('notes/') or '..' in key
    ):
        return False
    try:
        with db() as c:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(
                     object_key,workspace_id,reason,reconcile_until)
                   VALUES(%s,%s,'orphan',CASE WHEN %s
                     THEN clock_timestamp()+interval '24 hours' ELSE NULL END)
                   ON CONFLICT(object_key) DO UPDATE SET
                     workspace_id=excluded.workspace_id,
                     reason='orphan',
                     deleted_at=NULL, cleanup_token=NULL,
                     next_try=clock_timestamp(), attempts=0,
                     reconcile_until=CASE
                       WHEN excluded.reconcile_until IS NOT NULL
                         AND (meeting_cleanup_ledger.reconcile_until IS NULL
                              OR excluded.reconcile_until
                                 > meeting_cleanup_ledger.reconcile_until)
                       THEN excluded.reconcile_until
                       ELSE meeting_cleanup_ledger.reconcile_until END''',
                (key, str(workspace_id), bool(provisional)),
            )
        return True
    except Exception:
        logger.warning(
            'storage_cleanup_enqueue_failed operation=meeting_adoption_stage_cleanup',
        )
        return False


def _cleanup_staged_note_object(client, key, version_id, workspace_id):
    if not key:
        return
    if client is None:
        logger.warning(
            'storage_cleanup_failed operation=meeting_adoption_stage_cleanup',
        )
        _enqueue_note_cleanup(workspace_id, key)
        return
    try:
        if version_id:
            client.delete_object(Bucket='wiki', Key=key, VersionId=version_id)
        ids = _exact_key_version_ids(client, key)
        if ids is None:
            if not version_id:
                client.delete_object(Bucket='wiki', Key=key)
            return
        for vid in ids:
            client.delete_object(Bucket='wiki', Key=key, VersionId=vid)
        remaining = _exact_key_version_ids(client, key)
        if remaining is None or remaining:
            raise _IntegrityError()
    except Exception:
        logger.warning(
            'storage_cleanup_failed operation=meeting_adoption_stage_cleanup',
        )
        _enqueue_note_cleanup(workspace_id, key)


def _sqlstate_of(exc):
    if not isinstance(exc, psycopg.Error):
        return None
    sqlstate = getattr(exc, 'sqlstate', None)
    if type(sqlstate) is not str:
        return None
    sqlstate = sqlstate.strip().upper()
    if len(sqlstate) != 5 or not sqlstate.isalnum():
        return None
    return sqlstate


def _sqlstate_uncertain(exc):
    sqlstate = _sqlstate_of(exc)
    if sqlstate is None:
        return True
    if sqlstate in UNCERTAIN_COMMIT_SQLSTATES:
        return True
    if sqlstate.startswith('08') or sqlstate.startswith('57P'):
        return True
    try:
        pg_errors.lookup(sqlstate)
    except KeyError:
        return True
    return False


def _probe_adoption_rolled_back(workspace_id, recording_id, expected_revision):
    try:
        with db() as c:
            row = c.execute(
                '''SELECT revision FROM meeting_recordings
                   WHERE workspace_id=%s AND id=%s''',
                (workspace_id, recording_id),
            ).fetchone()
        if not row:
            return False
        return int(row['revision']) == int(expected_revision)
    except BaseException:
        return False


def _transaction_rolled_back_proven(c, exc, probe):
    if not isinstance(exc, psycopg.Error) or _sqlstate_uncertain(exc):
        return False
    raw = getattr(c, 'connection', c)
    if getattr(raw, 'closed', False):
        return False
    try:
        raw.rollback()
    except BaseException:
        return False
    try:
        if raw.info.transaction_status != TransactionStatus.IDLE:
            return False
    except BaseException:
        return False
    try:
        return bool(probe())
    except BaseException:
        return False


def _classify_transaction_failure(c, exc, probe):
    if _transaction_rolled_back_proven(c, exc, probe):
        return 'rolled_back'
    raw = getattr(c, 'connection', c)
    try:
        if not getattr(raw, 'closed', False):
            raw.rollback()
    except BaseException:
        pass
    return 'ambiguous'


def _commit_transaction(c, probe):
    raw = getattr(c, 'connection', c)
    try:
        raw.commit()
    except BaseException as exc:
        return _classify_transaction_failure(c, exc, probe)
    return 'committed'


def _allow_fixed_failure_response(conn):
    return None


def _mark_fixed_failure_response(scope):
    # Only fixed, redacted 500 commit-failure responses set this. It prevents
    # the outer PolicyBoundary gate from replacing the required no-store 500
    # outcome with a retryable 409 policy-version message after a failed
    # commit; normal/non-ambiguous requests never register this callback.
    if getattr(scope, 'state', None) is not None:
        scope.state['agent_check'] = _allow_fixed_failure_response


def _refresh_policy_version(c, scope):
    if getattr(scope, 'state', None) is None:
        return False
    try:
        scope.state['policy_version'] = version(c)
        return True
    except BaseException:
        pass
    try:
        with db() as probe_c:
            state_version = version(probe_c)
        scope.state['policy_version'] = state_version
        return True
    except BaseException:
        return False


def _commit_meeting_adoption(scope, mid, parsed):
    wid = scope.principal.workspace_id
    with db() as c:
        _lock_shared(c)
        plan = _plan_adoption(c, scope, mid, parsed)
    ledger = []
    staging_client = None
    uploaded_key = None
    staged_version = None
    commit_state = 'not_attempted'
    probe = lambda: _probe_adoption_rolled_back(
        wid, plan['recording_id'], plan['recording_revision'],
    )
    try:
        try:
            staging_client = _VersionCapturingS3(store.s3_client(), wid)
            _client, uploaded_key = store.upload_note_object(
                plan['new_note_id'] or plan['target_note_id'],
                plan['planned_note_revision'],
                plan['body'],
                client=staging_client,
                ledger=ledger,
            )
            staged_version = staging_client.version_id
        except Exception:
            if ledger:
                uploaded_key = ledger[-1][1]
            _fail(502, 'meeting_storage_failed')
        try:
            c = db()
        except Exception:
            commit_state = 'not_attempted'
            _mark_fixed_failure_response(scope)
            _fail(500, 'meeting_commit_failed')
        try:
            with c:
                try:
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                    live = _plan_adoption(
                        c, scope, mid, parsed, lock_recording=True,
                        new_note_id=plan['new_note_id'],
                    )
                    if (
                        live['proposal_digest'] != plan['proposal_digest']
                        or live['proposal_digest'] != parsed['proposal_digest']
                        or live['body'] != plan['body']
                        or live['markdown'] != plan['markdown']
                        or live['title'] != plan['title']
                        or live['target_note_id'] != plan['target_note_id']
                        or live['expected_note_revision'] != plan['expected_note_revision']
                        or live['new_note_id'] != plan['new_note_id']
                        or live['planned_note_revision'] != plan['planned_note_revision']
                        or live['rendered_sha256'] != plan['rendered_sha256']
                        or live['recording_revision'] != plan['recording_revision']
                    ):
                        _fail(409, 'adoption_precondition_stale')
                    if live['mode'] == 'create':
                        note_id = live['new_note_id']
                        try:
                            store.commit_uploaded_note(
                                live['title'], live['body'], uploaded_key,
                                connection=c, scope=scope, new_note_id=note_id,
                                acquire_lock=False, verify_scope=False, stamp_scope=False,
                                has_external_connection=False,
                            )
                            c.execute(
                                '''UPDATE notes SET restricted=true
                                   WHERE id=%s AND workspace_id=%s AND NOT deleted''',
                                (note_id, wid),
                            )
                            # Restricted notes are invisible even to an editor creator
                            # without a grant; grant only the acting creator, no others.
                            c.execute(
                                '''INSERT INTO note_grants(note_id,subject_kind,subject_id)
                                   VALUES(%s,'user',%s)''',
                                (note_id, scope.principal.user_id),
                            )
                        except RuntimeError:
                            _fail(409, 'adoption_precondition_stale')
                        except LookupError:
                            _fail(403, 'adoption_access_denied')
                        except ValueError:
                            _fail(413, 'meeting_too_large')
                        new_revision = 1
                    else:
                        note_id = live['target_note_id']
                        try:
                            store.commit_uploaded_note(
                                live['title'], live['body'], uploaded_key,
                                connection=c, note_id=note_id,
                                expected=parsed['expected_note_revision'],
                                scope=scope, acquire_lock=False, verify_scope=False,
                                stamp_scope=False, has_external_connection=False,
                            )
                        except RuntimeError as exc:
                            if str(exc) == 'collaboration_required':
                                _fail(409, 'collaborative_target')
                            _fail(409, 'meeting_revision_conflict')
                        except LookupError:
                            _fail(403, 'adoption_access_denied')
                        except ValueError:
                            _fail(413, 'meeting_too_large')
                        new_revision = parsed['expected_note_revision'] + 1
                    # Consume the reviewed recording revision so identical or
                    # concurrent replays cannot create or append twice without a
                    # fresh preview; no migration receipt table is introduced here.
                    updated = c.execute(
                        '''UPDATE meeting_recordings SET revision=revision+1
                           WHERE workspace_id=%s AND id=%s AND revision=%s
                           RETURNING revision''',
                        (wid, live['recording_id'], live['recording_revision']),
                    ).fetchone()
                    if not updated:
                        _fail(409, 'meeting_revision_conflict')
                    scope.stamp(c)
                except HTTPException:
                    raise
                except Exception as exc:
                    outcome = _classify_transaction_failure(c, exc, probe)
                    if outcome == 'rolled_back':
                        commit_state = 'rolled_back'
                        _refresh_policy_version(c, scope)
                        _mark_fixed_failure_response(scope)
                        _fail(500, 'meeting_commit_failed')
                    commit_state = 'ambiguous'
                    store.log_ambiguous_commit('meeting_adoption_commit')
                    _refresh_policy_version(c, scope)
                    _mark_fixed_failure_response(scope)
                    _fail(500, 'meeting_commit_uncertain')
                outcome = _commit_transaction(c, probe)
                if outcome == 'committed':
                    commit_state = 'committed'
                elif outcome == 'rolled_back':
                    commit_state = 'rolled_back'
                    _refresh_policy_version(c, scope)
                    _mark_fixed_failure_response(scope)
                    _fail(500, 'meeting_commit_failed')
                else:
                    commit_state = 'ambiguous'
                    # Preserve the staged version for safe operator reconciliation
                    # because the database commit outcome is unknown.
                    store.log_ambiguous_commit('meeting_adoption_commit')
                    _refresh_policy_version(c, scope)
                    _mark_fixed_failure_response(scope)
                    _fail(500, 'meeting_commit_uncertain')
                new_recording_revision = int(updated['revision'])
        except HTTPException:
            raise
        except Exception:
            if commit_state == 'committed':
                store.log_ambiguous_commit('meeting_adoption_commit')
                _refresh_policy_version(c, scope)
                _mark_fixed_failure_response(scope)
                _fail(500, 'meeting_commit_uncertain')
            if commit_state == 'ambiguous':
                _refresh_policy_version(c, scope)
                _mark_fixed_failure_response(scope)
                _fail(500, 'meeting_commit_uncertain')
            if commit_state == 'rolled_back':
                _refresh_policy_version(c, scope)
                _mark_fixed_failure_response(scope)
                _fail(500, 'meeting_commit_failed')
            commit_state = 'not_attempted'
            _mark_fixed_failure_response(scope)
            _fail(500, 'meeting_commit_failed')
    except BaseException:
        if commit_state in ('not_attempted', 'rolled_back'):
            _cleanup_staged_note_object(
                staging_client, uploaded_key, staged_version, wid,
            )
        raise
    return {
        'ok': True,
        'mode': plan['mode'],
        'workspace_id': wid,
        'recording_id': live['recording_id'],
        'recording_revision': new_recording_revision,
        'note_id': note_id,
        'revision': new_revision,
        'title': plan['title'],
        'rendered_sha256': plan['rendered_sha256'],
        'proposal_digest': plan['proposal_digest'],
    }


# ---------------------------------------------------------------------------
# Settings, note preflight and recording lifecycle HTTP routes
# ---------------------------------------------------------------------------

def register_meetings_api(app, current, write_guard):
    @app.get('/api/settings/meetings')
    def get_meeting_settings(row=Depends(current)):
        scope = row['scope']
        with db() as c:
            scope.authenticate(c)
            scope.admin(c)
            settings = _get_settings(c, scope.principal.workspace_id)
            return _public_settings(settings)

    @app.put('/api/settings/meetings')
    async def update_meeting_settings(request: Request, row=Depends(write_guard)):
        scope = row['scope']

        def owner_precheck():
            with db() as c:
                scope.authenticate(c)
                scope.admin(c)

        await asyncio.to_thread(owner_precheck)
        body = await _read_json_object(request)
        parsed = _validate_settings_payload(body)

        def save_settings():
            with mutation(scope) as c:
                wid = scope.principal.workspace_id
                existing = _get_settings(c, wid, lock=True)
                return _apply_settings_update(c, scope, existing, parsed)

        return await asyncio.to_thread(save_settings)

    @app.get('/api/notes/{nid}/meetings/preflight')
    def meetings_preflight(nid: str, row=Depends(current)):
        _require_env_enabled()
        scope = row['scope']
        with db() as c:
            _lock_shared(c)
            normalized = _authorize_note(c, scope, nid)
            settings = _get_settings(c, scope.principal.workspace_id)
            enabled = bool(settings and settings['enabled'])
            ready = False
            config_version = (
                int(settings['config_version'])
                if settings is not None and settings['config_version'] is not None
                else None
            )
            if enabled and _valid_settings_row(settings):
                try:
                    envelope = _envelope_from_row(settings)
                    if envelope is not None:
                        plaintext = decrypt_secret(envelope)
                        scrub_bytearray(plaintext)
                        ready = True
                except LocalCustodyError:
                    ready = False
            return {
                'enabled': enabled,
                'ready': ready,
                'config_version': config_version,
                'provider': PROVIDER,
                'language': 'ko',
                'recipient': PROVIDER_HOST,
                'supports_diarization': True,
                'diarization_default': True,
                'formats': sorted(FORMATS),
                'max_duration_ms': MAX_DURATION_MS,
                'max_bytes': MAX_TOTAL_BYTES,
                'max_part_bytes': MAX_PART_BYTES,
                'max_parts': MAX_PARTS,
                'limits': {
                    'max_bytes': MAX_TOTAL_BYTES,
                    'max_duration_ms': MAX_DURATION_MS,
                    'part_max_bytes': MAX_PART_BYTES,
                    'max_parts': MAX_PARTS,
                },
                'retention': 'delete_on_commit',
                'audio_expiry_hours': AUDIO_RETENTION_HOURS,
                'draft_expiry_days': DRAFT_RETENTION_DAYS,
                'consent_version': CONSENT_VERSION,
                'note_id': normalized,
            }

    @app.post('/api/notes/{nid}/meetings')
    async def create_meeting(nid: str, request: Request, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request)
        allowed = {
            'format', 'diarize', 'participant_consent', 'consent',
            'consent_version', 'idempotency_key',
        }
        if set(body) - allowed:
            _fail(400, 'meeting_request_invalid')
        consent_values = [
            body[key] for key in ('participant_consent', 'consent') if key in body
        ]
        if (
            not consent_values
            or any(type(value) is not bool for value in consent_values)
            or not all(consent_values)
        ):
            _fail(403, 'meeting_consent_required')
        if 'consent_version' in body:
            version = body['consent_version']
            if type(version) is not int or isinstance(version, bool) or version != CONSENT_VERSION:
                _fail(400, 'meeting_request_invalid')
        fmt = body.get('format', 'webm')
        if type(fmt) is not str or fmt not in FORMATS:
            _fail(400, 'meeting_format_invalid')
        diarize = body.get('diarize', True)
        if type(diarize) is not bool:
            _fail(400, 'meeting_request_invalid')
        header_key = request.headers.get('idempotency-key')
        body_key = body.get('idempotency_key')
        if header_key is not None and body_key is not None and header_key != body_key:
            _fail(400, 'meeting_request_invalid')
        idempotency_key = header_key if header_key is not None else body_key
        if idempotency_key is not None:
            if type(idempotency_key) is not str or not _IDEMPOTENCY_RE.fullmatch(idempotency_key):
                _fail(400, 'meeting_request_invalid')

        def create():
            with mutation(scope, admin=False) as c:
                normalized = _authorize_note(c, scope, nid)
                settings = _require_enabled_settings(c, scope.principal.workspace_id)
                wid = scope.principal.workspace_id
                if idempotency_key is not None:
                    existing = c.execute(
                        '''SELECT * FROM meeting_recordings
                           WHERE workspace_id=%s AND creator_id=%s AND idempotency_key=%s''',
                        (wid, scope.principal.user_id, idempotency_key),
                    ).fetchone()
                    if existing:
                        if (
                            str(existing['note_id']) != normalized
                            or existing['format'] != fmt
                            or bool(existing['diarize']) != diarize
                        ):
                            _fail(409, 'meeting_idempotency_conflict')
                        return _recording_public(existing)
                raw_key = bytearray(secrets.token_bytes(32))
                try:
                    try:
                        envelope = encrypt_secret(raw_key, version=1)
                    except LocalCustodyError as exc:
                        _custody_fail(exc)
                finally:
                    scrub_bytearray(raw_key)
                rid = str(uuid.uuid4())
                inserted = c.execute(
                    '''INSERT INTO meeting_recordings(
                         workspace_id,id,note_id,creator_id,state,config_version,
                         consent_version,consent_by,consent_purpose,format,diarize,
                         wrapped_audio_key,wrapped_audio_key_id,wrapped_audio_key_version,
                         expires_at,draft_expires_at,next_try,idempotency_key
                       ) VALUES(%s,%s,%s,%s,'uploading',%s,%s,%s,'meeting_recording',
                                %s,%s,%s,%s,%s,
                                clock_timestamp()+interval '24 hours',
                                clock_timestamp()+interval '7 days',now(),%s)
                       RETURNING *''',
                    (
                        wid, rid, normalized, scope.principal.user_id,
                        int(settings['config_version']), CONSENT_VERSION,
                        scope.principal.user_id, fmt, diarize,
                        envelope.ciphertext, envelope.key_id, envelope.version,
                        idempotency_key,
                    ),
                ).fetchone()
                return _recording_public(inserted)

        return await asyncio.to_thread(create)

    @app.put('/api/meetings/{mid}/parts/{ordinal}')
    async def upload_meeting_part(
        mid: str,
        ordinal: str,
        request: Request,
        row=Depends(write_guard),
    ):
        _require_env_enabled()
        scope = row['scope']
        if type(ordinal) is not str or not _ORDINAL_RE.fullmatch(ordinal):
            _fail(400, 'meeting_part_invalid')
        ordinal_int = int(ordinal)
        if ordinal_int >= MAX_PARTS:
            _fail(400, 'meeting_part_invalid')
        if request.headers.get('content-encoding') is not None:
            _fail(400, 'meeting_part_invalid')
        content_length = request.headers.get('content-length')
        if content_length is not None:
            if not content_length.isdigit():
                _fail(400, 'meeting_part_invalid')
            declared = int(content_length)
            if declared <= 0:
                _fail(400, 'meeting_part_invalid')
            if declared > MAX_PART_BYTES:
                _fail(413, 'meeting_part_too_large')
        raw = bytearray()
        try:
            try:
                async with asyncio.timeout(UPLOAD_TIMEOUT_SECONDS):
                    async for chunk in request.stream():
                        if not chunk:
                            continue
                        if len(raw) + len(chunk) > MAX_PART_BYTES:
                            _fail(413, 'meeting_part_too_large')
                        raw.extend(chunk)
            except TimeoutError:
                _fail(504, 'meeting_timeout')
            if not raw:
                _fail(400, 'meeting_part_invalid')
            if content_length is not None and int(content_length) != len(raw):
                _fail(400, 'meeting_part_invalid')
            # Shield the queued job too. Only its thread may scrub after handoff.
            future = asyncio.get_running_loop().run_in_executor(
                None, _upload_owned_part, scope, mid, ordinal_int, raw,
            )
            raw = None
            return await asyncio.shield(future)
        finally:
            if raw is not None:
                scrub_bytearray(raw)

    @app.get('/api/meetings/{mid}')
    def get_meeting(mid: str, row=Depends(current)):
        _require_env_enabled()
        scope = row['scope']
        with db() as c:
            _lock_shared(c)
            recording = _recording_row(c, scope, mid)
            _require_enabled_settings(c, scope.principal.workspace_id)
            parts = c.execute(
                '''SELECT ordinal FROM meeting_parts
                   WHERE workspace_id=%s AND recording_id=%s
                     AND attached AND cleanup_state='active'
                   ORDER BY ordinal''',
                (recording['workspace_id'], recording['id']),
            ).fetchall()
            ordinals = [int(part['ordinal']) for part in parts]
            payload = _recording_public(recording)
            payload['acknowledged_parts'] = ordinals
            payload['acknowledged_ranges'] = _part_ranges(ordinals)
            if recording['state'] == 'ready' and _future(recording['draft_expires_at']):
                payload['transcript'] = {
                    'segments': recording['segments'],
                    'speaker_labels': recording['speaker_labels'],
                    'draft_expires_at': _utc_iso(recording['draft_expires_at']),
                }
            else:
                payload['transcript'] = None
            return payload

    @app.post('/api/meetings/{mid}/finalize')
    async def finalize_meeting(mid: str, request: Request, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request, allow_empty=True)
        if set(body) - {'duration_ms'}:
            _fail(400, 'meeting_request_invalid')
        header = request.headers.get('x-meeting-duration-ms')
        header_value = None
        if header is not None:
            if not header.isdigit():
                _fail(400, 'meeting_duration_invalid')
            header_value = int(header)
        if 'duration_ms' in body:
            duration = body['duration_ms']
        elif header_value is not None:
            duration = header_value
        else:
            _fail(400, 'meeting_duration_invalid')
        if type(duration) is not int or isinstance(duration, bool) or duration < 1:
            _fail(400, 'meeting_duration_invalid')
        if header_value is not None and header_value != duration:
            _fail(400, 'meeting_duration_invalid')
        if duration > MAX_DURATION_MS:
            _fail(413, 'meeting_duration_too_long')
        return await asyncio.to_thread(_finalize_recording, scope, mid)

    @app.post('/api/meetings/{mid}/transcribe')
    async def transcribe_meeting(mid: str, request: Request, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request)
        allowed = {
            'manifest_sha256', 'config_version',
            'provider_consent', 'external_processing_consent',
            'retry_uncertain',
        }
        if set(body) - allowed:
            _fail(400, 'meeting_request_invalid')
        consent_values = [
            body[key]
            for key in ('provider_consent', 'external_processing_consent')
            if key in body
        ]
        if (
            not consent_values
            or any(type(value) is not bool for value in consent_values)
            or not all(consent_values)
        ):
            _fail(403, 'meeting_provider_consent_required')
        manifest = body.get('manifest_sha256')
        if type(manifest) is not str or not _HEX64_RE.fullmatch(manifest):
            _fail(400, 'meeting_request_invalid')
        config_version = body.get('config_version')
        if (
            type(config_version) is not int
            or isinstance(config_version, bool)
            or config_version < 1
        ):
            _fail(400, 'meeting_request_invalid')
        retry_uncertain = body.get('retry_uncertain', False)
        if type(retry_uncertain) is not bool:
            _fail(400, 'meeting_request_invalid')
        result = await asyncio.to_thread(
            _transcribe_recording,
            scope, mid, manifest, config_version, retry_uncertain,
        )
        return JSONResponse(result, status_code=202)

    @app.patch('/api/meetings/{mid}/labels')
    async def patch_meeting_labels(mid: str, request: Request, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request)
        if set(body) != {'revision', 'labels'}:
            _fail(400, 'meeting_request_invalid')
        revision = body['revision']
        if type(revision) is not int or isinstance(revision, bool) or revision < 1:
            _fail(400, 'meeting_request_invalid')
        labels = _validate_labels(body['labels'])
        return await asyncio.to_thread(_patch_labels, scope, mid, revision, labels)

    @app.delete('/api/meetings/{mid}/audio')
    def delete_meeting_audio(mid: str, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        with mutation(scope, admin=False) as c:
            recording = _recording_row(c, scope, mid, lock=True)
            _notify_cancel(c, recording)
            _enqueue_parts_and_mark(c, recording, 'manual_delete')
            if recording['state'] == 'ready':
                new_state = 'ready'
                segments = recording['segments']
                labels = recording['speaker_labels']
            elif recording['state'] == 'expired':
                new_state = 'expired'
                segments = recording['segments']
                labels = recording['speaker_labels']
            else:
                new_state = 'cancelled'
                segments = []
                labels = {}
            updated = c.execute(
                '''UPDATE meeting_recordings SET
                     state=%s, wrapped_audio_key='', wrapped_audio_key_id='',
                     wrapped_audio_key_version=NULL, claim_token=NULL,
                     lease_until=NULL, sending_started_at=NULL,
                     error_code='audio_deleted', segments=%s::jsonb,
                     speaker_labels=%s::jsonb, revision=revision+1
                   WHERE workspace_id=%s AND id=%s RETURNING *''',
                (
                    new_state, json.dumps(segments), json.dumps(labels),
                    recording['workspace_id'], recording['id'],
                ),
            ).fetchone()
            return {
                'ok': True,
                'id': str(updated['id']),
                'workspace_id': str(recording['workspace_id']),
                'note_id': str(recording['note_id']),
                'state': updated['state'],
                'audio_deleted': True,
                'audio_present': False,
            }

    @app.delete('/api/meetings/{mid}')
    def delete_meeting(mid: str, row=Depends(write_guard)):
        _require_env_enabled()
        scope = row['scope']
        with mutation(scope, admin=False) as c:
            recording = _recording_row(c, scope, mid, lock=True)
            _notify_cancel(c, recording)
            _enqueue_parts_and_mark(c, recording, 'cancelled')
            deleted = c.execute(
                '''DELETE FROM meeting_recordings
                   WHERE workspace_id=%s AND id=%s RETURNING id''',
                (recording['workspace_id'], recording['id']),
            ).fetchone()
            if not deleted:
                _fail(404, 'Meeting not found or outside permitted scope')
            return {
                'ok': True, 'id': str(deleted['id']),
                'workspace_id': str(recording['workspace_id']),
                'note_id': str(recording['note_id']),
            }

    @app.post('/api/meetings/{mid}/adopt/preview')
    async def preview_meeting_adoption(
        mid: str, request: Request, row=Depends(write_guard),
    ):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request)
        parsed = _validate_adoption_request(body, commit=False)
        return await asyncio.to_thread(
            _preview_meeting_adoption, scope, mid, parsed,
        )

    @app.post('/api/meetings/{mid}/adopt')
    async def adopt_meeting(
        mid: str, request: Request, row=Depends(write_guard),
    ):
        _require_env_enabled()
        scope = row['scope']
        body = await _read_json_object(request)
        parsed = _validate_adoption_request(body, commit=True)
        return await asyncio.to_thread(
            _commit_meeting_adoption, scope, mid, parsed,
        )


# ---------------------------------------------------------------------------
# Part upload and finalize helpers
# ---------------------------------------------------------------------------

def _upload_owned_part(scope, mid, ordinal, raw):
    try:
        return _upload_part_sync(scope, mid, ordinal, raw)
    finally:
        scrub_bytearray(raw)


def _upload_part_sync(scope, mid, ordinal, raw):
    sha = hashlib.sha256(raw).hexdigest()
    length = len(raw)
    reservation = None
    with mutation(scope, admin=False) as c:
        recording = _recording_row(c, scope, mid, lock=True)
        _require_enabled_settings(c, scope.principal.workspace_id)
        if recording['state'] != 'uploading':
            _fail(409, 'meeting_not_uploading')
        if not _future(recording['expires_at']):
            _fail(409, 'meeting_expired')
        if not recording['wrapped_audio_key']:
            _fail(409, 'meeting_audio_deleted')
        existing = c.execute(
            '''SELECT * FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s FOR UPDATE''',
            (recording['workspace_id'], recording['id'], ordinal),
        ).fetchone()
        if existing:
            if (
                existing['attached']
                and existing['cleanup_state'] == 'active'
                and existing['sha256'] == sha
                and int(existing['bytes']) == length
            ):
                return {
                    'ordinal': ordinal,
                    'bytes': int(existing['bytes']),
                    'sha256': existing['sha256'],
                    'acknowledged': True,
                    'duplicate': True,
                }
            _fail(409, 'meeting_part_conflict')
        if ordinal == 0 and not _magic_matches(recording['format'], raw):
            _fail(415, 'meeting_format_invalid')
        totals = c.execute(
            '''SELECT coalesce(sum(bytes),0) AS n, coalesce(max(ordinal),-1)+1 AS next,
                      bool_or(NOT attached) AS pending FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()
        if int(totals['n']) + length > MAX_TOTAL_BYTES:
            _fail(413, 'meeting_too_large')
        if ordinal != totals['next'] or totals['pending']:
            _fail(409, 'meeting_parts_incomplete')
        object_key = _part_object_key(
            recording['workspace_id'], recording['id'], ordinal,
        )
        nonce = secrets.token_bytes(12)
        meta = {
            'alg': 'aes-256-gcm',
            'nonce_hex': nonce.hex(),
            'version': 1,
        }
        c.execute(
            '''INSERT INTO meeting_parts(
                 workspace_id,recording_id,ordinal,object_key,bytes,sha256,
                 encryption_meta,cleanup_state,attached
               ) VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb,'active',false)''',
            (
                recording['workspace_id'], recording['id'], ordinal,
                object_key, length, sha, json.dumps(meta),
            ),
        )
        reservation = {
            'workspace_id': str(recording['workspace_id']),
            'recording_id': str(recording['id']),
            'ordinal': ordinal,
            'object_key': object_key,
            'nonce': nonce,
            'key_id': recording['wrapped_audio_key_id'],
            'key_version': int(recording['wrapped_audio_key_version']),
            'key_ciphertext': recording['wrapped_audio_key'],
            'key_updated_at': _utc_iso(recording['created_at']),
        }

    encrypted_body = bytearray()
    key = None
    try:
        try:
            key = decrypt_secret(
                EncryptedSecret(
                    key_id=reservation['key_id'],
                    version=reservation['key_version'],
                    ciphertext=reservation['key_ciphertext'],
                    updated_at=reservation['key_updated_at'],
                )
            )
        except LocalCustodyError as exc:
            _drop_unattached_part(
                reservation['workspace_id'], reservation['recording_id'],
                ordinal, reservation['object_key'], enqueue_ledger=False,
            )
            _custody_fail(exc)
        try:
            gcm = AESGCM(bytes(key))
            ciphertext = gcm.encrypt(
                reservation['nonce'],
                bytes(raw),
                _part_aad(
                    reservation['workspace_id'],
                    reservation['recording_id'],
                    ordinal,
                ),
            )
            encrypted_body.extend(reservation['nonce'])
            encrypted_body.extend(ciphertext)
        except Exception:
            _drop_unattached_part(
                reservation['workspace_id'], reservation['recording_id'],
                ordinal, reservation['object_key'], enqueue_ledger=False,
            )
            _fail(502, 'meeting_storage_failed')
        try:
            client = s3(config=Config(connect_timeout=CONNECT_TIMEOUT_SECONDS,
                                      read_timeout=UPLOAD_TIMEOUT_SECONDS,
                                      retries={'total_max_attempts': 1}))
            client.put_object(
                Bucket='wiki',
                Key=reservation['object_key'],
                Body=bytes(encrypted_body),
                ContentType='application/octet-stream',
            )
        except Exception:
            _drop_unattached_part(
                reservation['workspace_id'], reservation['recording_id'],
                ordinal, reservation['object_key'], enqueue_ledger=True, uncertain=True,
            )
            _fail(502, 'meeting_storage_failed')
    finally:
        if key is not None:
            scrub_bytearray(key)
        scrub_bytearray(encrypted_body)

    try:
        with mutation(scope, admin=False) as c:
            recording = _recording_row(c, scope, mid, lock=True)
            settings_now = _get_settings(c, scope.principal.workspace_id)
            if (
                settings_now is None
                or not settings_now['enabled']
                or not _valid_settings_row(settings_now)
                or recording['state'] != 'uploading'
                or not recording['wrapped_audio_key']
                or not _future(recording['expires_at'])
            ):
                raise _RecordingChanged()
            part = c.execute(
                '''SELECT * FROM meeting_parts
                   WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s
                   FOR UPDATE''',
                (recording['workspace_id'], recording['id'], ordinal),
            ).fetchone()
            if (
                not part
                or part['object_key'] != reservation['object_key']
                or part['attached']
                or part['cleanup_state'] != 'active'
                or part['sha256'] != sha
                or int(part['bytes']) != length
            ):
                raise _RecordingChanged()
            c.execute(
                '''UPDATE meeting_parts SET attached=true, cleanup_state='active'
                   WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s
                     AND object_key=%s''',
                (
                    recording['workspace_id'], recording['id'], ordinal,
                    reservation['object_key'],
                ),
            )
            total = c.execute(
                '''SELECT coalesce(sum(bytes),0) AS n FROM meeting_parts
                   WHERE workspace_id=%s AND recording_id=%s
                     AND attached AND cleanup_state='active' ''',
                (recording['workspace_id'], recording['id']),
            ).fetchone()['n']
            if int(total) > MAX_TOTAL_BYTES:
                raise _RecordingChanged()
            c.execute(
                '''UPDATE meeting_recordings SET total_bytes=%s
                   WHERE workspace_id=%s AND id=%s''',
                (int(total), recording['workspace_id'], recording['id']),
            )
            return {
                'ordinal': ordinal,
                'bytes': length,
                'sha256': sha,
                'acknowledged': True,
                'duplicate': False,
            }
    except Exception as exc:
        _drop_unattached_part(
            reservation['workspace_id'], reservation['recording_id'],
            ordinal, reservation['object_key'], enqueue_ledger=True,
        )
        if isinstance(exc, _RecordingChanged):
            _fail(409, 'meeting_recording_changed')
        raise


def _drop_unattached_part(workspace_id, recording_id, ordinal, object_key, *,
                          enqueue_ledger, uncertain=False):
    with db() as c:
        c.execute(
            '''DELETE FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s
                 AND object_key=%s AND NOT attached''',
            (workspace_id, recording_id, ordinal, object_key),
        )
        if enqueue_ledger:
            # A confirmed late PUT supersedes the provisional reservation window.
            # An ambiguous result always keeps reconciliation active.
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason,reconcile_until)
                   SELECT %s,%s,'orphan',
                          CASE WHEN %s THEN clock_timestamp()+interval '24 hours' END
                   WHERE NOT EXISTS (
                     SELECT 1 FROM meeting_parts WHERE object_key=%s
                       AND attached AND cleanup_state='active'
                   ) ON CONFLICT(object_key) DO UPDATE SET
                     deleted_at=NULL, cleanup_token=NULL, next_try=clock_timestamp(), attempts=0,
                     reconcile_until=excluded.reconcile_until''',
                (object_key, workspace_id, uncertain, object_key),
            )


def _media_duration_ms(fmt, chunks, size):
    # Forward-only probe. Skip payloads in place, including MP4 mdat before moov.
    chunk = b''
    offset = position = 0

    def read(n, *, skip=False):
        nonlocal chunk, offset, position
        if n < 0 or position + n > size or (not skip and n > 4096):
            raise ValueError
        result = b''
        while n:
            if offset == len(chunk):
                chunk = next(chunks)
                offset = 0
            count = min(n, len(chunk) - offset)
            if not skip:
                result += chunk[offset:offset + count]
            position += count
            offset += count
            n -= count
        return result

    def ebml_int(identifier=False):
        first = read(1)[0]
        width = 9 - first.bit_length()
        if width > (4 if identifier else 8):
            raise ValueError
        value = first if identifier else first & (255 >> width)
        value = (value << (8 * (width - 1))) | int.from_bytes(read(width - 1))
        if not identifier and value == (1 << (7 * width)) - 1:
            return None
        return value

    if fmt == 'wav':
        if read(4) != b'RIFF' or int.from_bytes(read(4), 'little') != size - 8 or read(4) != b'WAVE':
            raise ValueError
        rate = data = 0
        for _ in range(1024):
            name, length = struct.unpack('<4sI', read(8))
            if name == b'fmt ':
                if rate or length < 16:
                    raise ValueError
                codec, channels, hz, rate, align, bits = struct.unpack('<HHIIHH', read(16))
                if (codec != 1 or not rate or not bits or bits % 8
                        or channels * bits != align * 8 or rate != hz * align):
                    raise ValueError
                length -= 16
            elif name == b'data':
                if data or not rate or not length or length % align:
                    raise ValueError
                data = length
            read(length + length % 2, skip=True)
            if position == size and rate and data:
                return (data * 1000 + rate - 1) // rate
    elif fmt == 'ogg':
        # One logical Opus or Vorbis stream, ending on a complete EOS page.
        previous = 0
        for index in range(100000):
            magic, version, flags, granule, serial, seq, _, count = struct.unpack(
                '<4sBBQIIIB', read(27),
            )
            if magic != b'OggS' or version or seq != index:
                raise ValueError
            length = sum(read(count))
            if not index:
                stream = serial
                if flags != 2 or length < 19:
                    raise ValueError
                header = read(19)
                length -= 19
                if header.startswith(b'OpusHead'):
                    rate, delay = 48000, int.from_bytes(header[10:12], 'little')
                elif header.startswith(b'\x01vorbis'):
                    rate, delay = int.from_bytes(header[12:16], 'little'), 0
                else:
                    raise ValueError
            if not rate or serial != stream or (index and flags & 2):
                raise ValueError
            read(length, skip=True)
            if granule != 2**64 - 1:
                if granule < previous:
                    raise ValueError
                previous = granule
            if flags & 4:
                if position != size or granule == 2**64 - 1:
                    raise ValueError
                return ((granule - delay) * 1000 + rate - 1) // rate
    elif fmt == 'mp4':
        end = size
        movie = False
        for _ in range(4096):
            start = position
            length, name = struct.unpack('>I4s', read(8))
            if length == 1:
                length = int.from_bytes(read(8))
            stop = start + length
            if not position <= stop <= end:
                raise ValueError
            if not movie and name == b'moov':
                movie, end = True, stop
            elif movie and name == b'mvhd':
                version = read(4)[0]
                if version > 1 or stop - position < (28 if version else 16):
                    raise ValueError
                width = 8 if version else 4
                read(2 * width, skip=True)
                scale = int.from_bytes(read(4))
                duration = int.from_bytes(read(width))
                if not scale or duration == 2**(8 * width) - 1:
                    raise ValueError
                return (duration * 1000 + scale - 1) // scale
            else:
                read(stop - position, skip=True)
    elif fmt == 'webm':
        # Chrome streams unknown-sized Segment/Cluster elements. Bound traversal
        # by parent ends and a fixed element budget. Never scan packet bytes for IDs.
        budget = 1_000_000

        def element(parent):
            nonlocal budget
            budget -= 1
            if budget < 0 or position >= parent:
                raise ValueError
            tag, length = ebml_int(True), ebml_int()
            if length is None and tag not in (0x18538067, 0x1f43b675):
                raise ValueError
            stop = parent if length is None else position + length
            if not position <= stop <= parent:
                raise ValueError
            return tag, stop, length is None

        def unsigned(stop):
            if not 1 <= stop - position <= 8:
                raise ValueError
            return int.from_bytes(read(stop - position))

        tag, end, _ = element(size)
        if tag != 0x1a45dfa3:
            raise ValueError
        webm = False
        while position < end:
            tag, stop, _ = element(end)
            if tag == 0x4282:
                if webm or read(stop - position) != b'webm':
                    raise ValueError
                webm = True
            else:
                read(stop - position, skip=True)
        tag, end, _ = element(size)
        if tag != 0x18538067 or end != size:
            raise ValueError
        info = False
        scale = duration = track = None
        cluster_end = group_end = timestamp = None
        streaming = have_block = group_block = False
        last = -1
        measured_ns = 0
        while position < end:
            if position == group_end:
                if not group_block:
                    raise ValueError
                group_end = None
            if position == cluster_end:
                if not have_block:
                    raise ValueError
                cluster_end = None
            tag, stop, unknown = element(group_end or cluster_end or end)
            if tag == 0x1549a966 and cluster_end is None:
                if info:
                    raise ValueError
                info = True
                while position < stop:
                    field, limit, _ = element(stop)
                    if field == 0x2ad7b1:
                        if scale is not None:
                            raise ValueError
                        scale = unsigned(limit)
                        if not scale:
                            raise ValueError
                    elif field == 0x4489:
                        width = limit - position
                        if duration is not None or width not in (4, 8):
                            raise ValueError
                        duration = struct.unpack('>f' if width == 4 else '>d', read(width))[0]
                    else:
                        read(limit - position, skip=True)
                scale = scale or 1000000
                if duration is not None:
                    if not math.isfinite(duration) or duration <= 0:
                        raise ValueError
                    return math.ceil(duration * scale / 1000000)
            elif tag == 0x1654ae6b and cluster_end is None:
                # Only the single unlaced Opus audio track emitted by MediaRecorder.
                entry, limit, _ = element(stop)
                if track is not None or entry != 0xae or limit != stop:
                    raise ValueError
                audio = opus = False
                while position < stop:
                    field, limit, _ = element(stop)
                    if field == 0xd7:
                        if track is not None:
                            raise ValueError
                        track = unsigned(limit)
                    elif field == 0x83:
                        audio = unsigned(limit) == 2
                    elif field == 0x86:
                        opus = read(limit - position) == b'A_OPUS'
                    else:
                        read(limit - position, skip=True)
                if not track or not audio or not opus:
                    raise ValueError
            elif tag == 0x1f43b675:
                if not webm or not info or not track or group_end is not None:
                    raise ValueError
                if cluster_end is not None and (not streaming or not have_block):
                    raise ValueError
                cluster_end, streaming = stop, unknown
                timestamp, have_block = None, False
            elif tag == 0xe7 and cluster_end is not None and group_end is None:
                if timestamp is not None:
                    raise ValueError
                timestamp = unsigned(stop)
            elif tag == 0xa0 and cluster_end is not None and group_end is None:
                group_end, group_block = stop, False
            elif tag in (0xa3, 0xa1):
                if (timestamp is None or cluster_end is None
                        or (tag == 0xa1) != (group_end is not None)
                        or (group_end is not None and group_block)):
                    raise ValueError
                if ebml_int() != track or stop - position < 4:
                    raise ValueError
                relative, flags, toc = struct.unpack('>hBB', read(4))
                ticks = timestamp + relative
                if flags & (0x76 if tag == 0xa3 else 0xf7) or ticks < 0 or ticks <= last:
                    raise ValueError
                # RFC 6716 §3.1: include the final packet, not just its start.
                config, code = toc >> 3, toc & 3
                if config >= 16:
                    frame_us = 2500 << (config & 3)
                elif config >= 12:
                    frame_us = 10000 << (config & 1)
                else:
                    frame_us = (10000, 20000, 40000, 60000)[config & 3]
                if code == 3 and position == stop:
                    raise ValueError
                frames = (read(1)[0] & 63) if code == 3 else (1 if code == 0 else 2)
                if not frames or frames * frame_us > 120000 or position >= stop:
                    raise ValueError
                last = ticks
                measured_ns = max(measured_ns, ticks * scale + frames * frame_us * 1000)
                if measured_ns > 2**63 - 1:
                    raise ValueError
                have_block = True
                group_block = group_end is not None
                read(stop - position, skip=True)
            elif tag in (0xec, 0xbf) or (group_end is not None and tag in (0x9b, 0x75a2)):
                read(stop - position, skip=True)
            elif cluster_end is None and tag in (0x114d9b74, 0x1254c367):
                read(stop - position, skip=True)
            else:
                raise ValueError
        if have_block and (group_end is None or group_block) and measured_ns:
            return (measured_ns + 999999) // 1000000
    raise ValueError


def _finalize_recording(scope, mid):
    with db() as c:
        _lock_shared(c)
        recording = _recording_row(c, scope, mid)
        _require_enabled_settings(c, scope.principal.workspace_id)
        if recording['state'] not in ('uploading', 'sealed'):
            _fail(409, 'meeting_not_uploading')
        if not recording['wrapped_audio_key']:
            _fail(409, 'meeting_audio_deleted')
        if not _future(recording['expires_at']):
            _fail(409, 'meeting_expired')
        parts = c.execute(
            '''SELECT ordinal,object_key,bytes,sha256,encryption_meta
               FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' AND attached
               ORDER BY ordinal''',
            (recording['workspace_id'], recording['id']),
        ).fetchall()
        pending = c.execute(
            '''SELECT count(*) AS n FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND (cleanup_state<>'active' OR NOT attached)''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()['n']
        if pending or not parts:
            _fail(409, 'meeting_parts_incomplete')
        if len(parts) > MAX_PARTS:
            _fail(409, 'meeting_parts_incomplete')
        snapshot_parts = []
        expected_total = 0
        for index, part in enumerate(parts):
            ordinal = int(part['ordinal'])
            size = int(part['bytes'])
            if ordinal != index or not 1 <= size <= MAX_PART_BYTES:
                _fail(409, 'meeting_parts_incomplete')
            if not _HEX64_RE.fullmatch(part['sha256']):
                _fail(409, 'meeting_integrity_failed')
            meta = part['encryption_meta']
            if (
                type(meta) is not dict
                or meta.get('alg') != 'aes-256-gcm'
                or type(meta.get('nonce_hex')) is not str
                or len(meta.get('nonce_hex')) != 24
            ):
                _fail(409, 'meeting_integrity_failed')
            try:
                nonce = bytes.fromhex(meta['nonce_hex'])
            except ValueError:
                _fail(409, 'meeting_integrity_failed')
            snapshot_parts.append({
                'ordinal': ordinal,
                'object_key': part['object_key'],
                'bytes': size,
                'sha256': part['sha256'],
                'nonce': nonce,
            })
            expected_total += size
        if expected_total > MAX_TOTAL_BYTES:
            _fail(413, 'meeting_too_large')
        snapshot = {
            'workspace_id': str(recording['workspace_id']),
            'recording_id': str(recording['id']),
            'format': recording['format'],
            'state': recording['state'],
            'manifest_sha256': recording['manifest_sha256'],
            'duration_ms': int(recording['duration_ms']),
            'total_bytes': int(recording['total_bytes']),
            'key_id': recording['wrapped_audio_key_id'],
            'key_version': int(recording['wrapped_audio_key_version']),
            'key_ciphertext': recording['wrapped_audio_key'],
            'key_updated_at': _utc_iso(recording['created_at']),
            'parts': snapshot_parts,
        }

    key = None
    try:
        try:
            key = decrypt_secret(
                EncryptedSecret(
                    key_id=snapshot['key_id'],
                    version=snapshot['key_version'],
                    ciphertext=snapshot['key_ciphertext'],
                    updated_at=snapshot['key_updated_at'],
                )
            )
        except LocalCustodyError as exc:
            _custody_fail(exc)
        hasher = hashlib.sha256()
        total = 0
        try:
            gcm = AESGCM(bytes(key))
            client = s3()

            def verified_parts():
                nonlocal total
                for index, part in enumerate(snapshot['parts']):
                    encrypted = _s3_get_bounded(
                        client, part['object_key'], MAX_PART_BYTES + 28,
                    )
                    plaintext = None
                    try:
                        if len(encrypted) < 12 + 16:
                            raise _IntegrityError()
                        body_nonce = bytes(encrypted[:12])
                        if body_nonce != part['nonce']:
                            raise _IntegrityError()
                        try:
                            decrypted = gcm.decrypt(
                                body_nonce,
                                bytes(encrypted[12:]),
                                _part_aad(
                                    snapshot['workspace_id'],
                                    snapshot['recording_id'],
                                    part['ordinal'],
                                ),
                            )
                        except Exception:
                            raise _IntegrityError() from None
                        plaintext = bytearray(decrypted)
                        del decrypted
                        if (
                            len(plaintext) != part['bytes']
                            or hashlib.sha256(plaintext).hexdigest() != part['sha256']
                        ):
                            raise _IntegrityError()
                        if index == 0 and not _magic_matches(snapshot['format'], plaintext):
                            raise _IntegrityError()
                        hasher.update(
                            f"{part['ordinal']}:{part['bytes']}:{part['sha256']}\n".encode('ascii')
                        )
                        total += part['bytes']
                        yield plaintext
                    finally:
                        if plaintext is not None:
                            scrub_bytearray(plaintext)
                        scrub_bytearray(encrypted)

            chunks = verified_parts()
            try:
                try:
                    measured = _media_duration_ms(snapshot['format'], chunks, expected_total)
                except (ValueError, OverflowError, StopIteration):
                    _fail(415, 'meeting_duration_unverified')
                if measured <= 0:
                    _fail(415, 'meeting_duration_unverified')
                if measured > MAX_DURATION_MS:
                    _fail(413, 'meeting_duration_too_long')
                # Header-only probes still authenticate the rest of the manifest.
                for _ in chunks:
                    pass
            finally:
                chunks.close()
        except HTTPException:
            raise
        except _IntegrityError:
            _fail(409, 'meeting_integrity_failed')
        except Exception:
            _fail(502, 'meeting_storage_failed')
        manifest = hasher.hexdigest()
    finally:
        if key is not None:
            scrub_bytearray(key)

    with mutation(scope, admin=False) as c:
        recording = _recording_row(c, scope, mid, lock=True)
        _require_enabled_settings(c, scope.principal.workspace_id)
        if recording['state'] not in ('uploading', 'sealed'):
            _fail(409, 'meeting_not_uploading')
        if not recording['wrapped_audio_key']:
            _fail(409, 'meeting_audio_deleted')
        if not _future(recording['expires_at']):
            _fail(409, 'meeting_expired')
        current_parts = c.execute(
            '''SELECT ordinal,object_key,bytes,sha256 FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' AND attached
               ORDER BY ordinal''',
            (recording['workspace_id'], recording['id']),
        ).fetchall()
        pending_now = c.execute(
            '''SELECT count(*) AS n FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND (cleanup_state<>'active' OR NOT attached)''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()['n']
        if pending_now or len(current_parts) != len(snapshot['parts']):
            _fail(409, 'meeting_parts_incomplete')
        for part, expected in zip(current_parts, snapshot['parts']):
            if (
                int(part['ordinal']) != expected['ordinal']
                or part['object_key'] != expected['object_key']
                or int(part['bytes']) != expected['bytes']
                or part['sha256'] != expected['sha256']
            ):
                _fail(409, 'meeting_parts_incomplete')
        if total > MAX_TOTAL_BYTES:
            _fail(413, 'meeting_too_large')
        if (
            recording['state'] == 'sealed'
            and recording['manifest_sha256'] == manifest
            and int(recording['duration_ms']) == measured
            and int(recording['total_bytes']) == total
        ):
            return _recording_public(recording)
        updated = c.execute(
            '''UPDATE meeting_recordings SET
                 state='sealed', total_bytes=%s, duration_ms=%s,
                 manifest_sha256=%s, error_code=NULL, revision=revision+1
               WHERE workspace_id=%s AND id=%s RETURNING *''',
            (total, measured, manifest, recording['workspace_id'], recording['id']),
        ).fetchone()
        return _recording_public(updated)


def _transcribe_recording(scope, mid, manifest, config_version, retry_uncertain):
    with mutation(scope, admin=False) as c:
        recording = _recording_row(c, scope, mid, lock=True)
        if recording['state'] == 'outcome_unknown':
            if not retry_uncertain:
                _fail(409, 'meeting_retry_confirmation_required')
        elif recording['state'] != 'sealed':
            _fail(409, 'meeting_not_sealed')
        settings = _require_enabled_settings(c, scope.principal.workspace_id)
        if (
            int(settings['config_version']) != int(recording['config_version'])
            or int(config_version) != int(settings['config_version'])
        ):
            _fail(409, 'meeting_config_changed')
        if recording['manifest_sha256'] != manifest:
            _fail(409, 'meeting_manifest_mismatch')
        if not recording['wrapped_audio_key']:
            _fail(409, 'meeting_audio_deleted')
        if not _future(recording['expires_at']):
            _fail(409, 'meeting_expired')
        parts = c.execute(
            '''SELECT ordinal,object_key,bytes,sha256 FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' AND attached
               ORDER BY ordinal''',
            (recording['workspace_id'], recording['id']),
        ).fetchall()
        if not parts or len(parts) > MAX_PARTS:
            _fail(409, 'meeting_parts_incomplete')
        hasher = hashlib.sha256()
        total = 0
        for index, part in enumerate(parts):
            ordinal = int(part['ordinal'])
            size = int(part['bytes'])
            if ordinal != index or not 1 <= size <= MAX_PART_BYTES:
                _fail(409, 'meeting_parts_incomplete')
            if not _HEX64_RE.fullmatch(part['sha256']):
                _fail(409, 'meeting_integrity_failed')
            hasher.update(f'{ordinal}:{size}:{part["sha256"]}\n'.encode('ascii'))
            total += size
        if total != int(recording['total_bytes']) or total > MAX_TOTAL_BYTES:
            _fail(409, 'meeting_integrity_failed')
        if hasher.hexdigest() != recording['manifest_sha256']:
            _fail(409, 'meeting_integrity_failed')
        try:
            envelope = _envelope_from_row(settings)
            if envelope is None:
                _fail(409, 'meetings_unconfigured')
            plaintext = decrypt_secret(envelope)
            scrub_bytearray(plaintext)
        except LocalCustodyError as exc:
            _custody_fail(exc)
        updated = c.execute(
            '''UPDATE meeting_recordings SET
                 state='queued', send_consent_at=now(), send_consent_by=%s,
                 send_consent_manifest_sha256=%s, send_consent_config_version=%s,
                 next_try=now(), attempts=0, claim_token=NULL, lease_until=NULL,
                 sending_started_at=NULL, error_code=NULL, revision=revision+1
               WHERE workspace_id=%s AND id=%s RETURNING *''',
            (
                scope.principal.user_id, manifest, int(settings['config_version']),
                recording['workspace_id'], recording['id'],
            ),
        ).fetchone()
        return _recording_public(updated)


def _validate_labels(labels):
    if type(labels) is not dict or not 1 <= len(labels) <= 64:
        _fail(400, 'meeting_label_invalid')
    cleaned = {}
    for key, value in labels.items():
        if type(key) is not str or not _SPEAKER_ID_RE.fullmatch(key):
            _fail(400, 'meeting_label_invalid')
        if type(value) is not str or not 1 <= len(value) <= 80:
            _fail(400, 'meeting_label_invalid')
        if value != value.strip() or any(
            ord(ch) < 0x20 or ord(ch) == 0x7F or ch in '<>' for ch in value
        ):
            _fail(400, 'meeting_label_invalid')
        cleaned[key] = value
    return cleaned


def _patch_labels(scope, mid, revision, labels):
    with mutation(scope, admin=False) as c:
        recording = _recording_row(c, scope, mid, lock=True)
        _require_enabled_settings(c, scope.principal.workspace_id)
        if recording['state'] != 'ready':
            _fail(409, 'meeting_not_ready')
        if not _future(recording['draft_expires_at']):
            _fail(409, 'meeting_draft_expired')
        if int(recording['revision']) != revision:
            _fail(409, 'meeting_revision_conflict')
        existing = (
            recording['speaker_labels']
            if isinstance(recording['speaker_labels'], dict)
            else {}
        )
        allowed_keys = set(existing.keys())
        if isinstance(recording['segments'], list):
            for segment in recording['segments']:
                if isinstance(segment, dict) and 'speaker_id' in segment:
                    allowed_keys.add(str(segment['speaker_id']))
        if not set(labels.keys()) <= allowed_keys:
            _fail(400, 'meeting_label_invalid')
        merged = dict(existing)
        merged.update(labels)
        if len(json.dumps(merged).encode('utf-8')) > 65536:
            _fail(400, 'meeting_label_invalid')
        updated = c.execute(
            '''UPDATE meeting_recordings SET speaker_labels=%s::jsonb,
                 revision=revision+1
               WHERE workspace_id=%s AND id=%s
               RETURNING revision,speaker_labels''',
            (
                json.dumps(merged), recording['workspace_id'], recording['id'],
            ),
        ).fetchone()
        return {
            'id': str(recording['id']),
            'workspace_id': str(recording['workspace_id']),
            'note_id': str(recording['note_id']),
            'revision': int(updated['revision']),
            'speaker_labels': updated['speaker_labels'],
        }


# ---------------------------------------------------------------------------
# Durable meeting worker lane, Deepgram pinned-IP streaming transport, sweeper
# ---------------------------------------------------------------------------

def _set_claim_failure(c, row, code):
    attempt = int(row['attempts'])
    if attempt >= MAX_ATTEMPTS:
        _enqueue_parts_and_mark(c, row, 'failed')
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='failed', error_code=%s, wrapped_audio_key='',
                 wrapped_audio_key_id='', wrapped_audio_key_version=NULL,
                 claim_token=NULL, lease_until=NULL, next_try=now(),
                 revision=revision+1
               WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
            (code, row['workspace_id'], row['id'], row['claim_token']),
        )
        return False
    delay = min(300, 2 ** max(1, attempt))
    c.execute(
        '''UPDATE meeting_recordings SET
             state='queued', error_code=%s, claim_token=NULL,
             lease_until=NULL, sending_started_at=NULL,
             next_try=clock_timestamp()+make_interval(secs=>%s),
             revision=revision+1
           WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
        (code, delay, row['workspace_id'], row['id'], row['claim_token']),
    )
    return True


def _worker_cancel(c, row, new_state, code, reason):
    _enqueue_parts_and_mark(c, row, reason)
    c.execute(
        '''UPDATE meeting_recordings SET
             state=%s, error_code=%s, wrapped_audio_key='',
             wrapped_audio_key_id='', wrapped_audio_key_version=NULL,
             claim_token=NULL, lease_until=NULL, segments='[]'::jsonb,
             speaker_labels='{}'::jsonb, revision=revision+1
           WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
        (new_state, code, row['workspace_id'], row['id'], row['claim_token']),
    )


def _claim_meeting_job():
    if not _env_enabled():
        return None
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        candidate = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE (state='queued'
                      OR (state='processing' AND lease_until<=clock_timestamp()
                          AND sending_started_at IS NULL))
                 AND next_try<=clock_timestamp()
                 AND attempts < %s
                 AND expires_at > clock_timestamp()
                 AND wrapped_audio_key <> ''
               ORDER BY next_try, created_at
               FOR UPDATE SKIP LOCKED LIMIT 1''',
            (MAX_ATTEMPTS,),
        ).fetchone()
        if not candidate:
            return None
        claim = str(uuid.uuid4())
        updated = c.execute(
            '''UPDATE meeting_recordings SET
                 state='processing', claim_token=%s,
                 lease_until=clock_timestamp()+make_interval(secs=>%s),
                 attempts=attempts+1, error_code=NULL
               WHERE workspace_id=%s AND id=%s
                 AND (state='queued'
                      OR (state='processing' AND sending_started_at IS NULL))
               RETURNING *''',
            (claim, LEASE_SECONDS, candidate['workspace_id'], candidate['id']),
        ).fetchone()
        if not updated:
            return None
        return {'recording': dict(updated)}


def _verify_worker_access(c, current, *, check_parts=True):
    if not current['wrapped_audio_key'] or not _future(current['lease_until']):
        return None, 'fenced'
    scope = AccessScope(
        Principal(str(current['creator_id']), str(current['workspace_id'])),
    )
    try:
        _authorize_note(c, scope, current['note_id'])
    except HTTPException:
        _worker_cancel(c, current, 'cancelled', 'access_denied', 'cancelled')
        return None, 'cancelled'
    if not _future(current['expires_at']):
        _worker_cancel(c, current, 'expired', 'audio_expired', 'expired')
        return None, 'cancelled'
    settings = _get_settings(c, current['workspace_id'])
    if not _env_enabled() or settings is None or not settings['enabled'] or not _valid_settings_row(settings):
        _worker_cancel(c, current, 'cancelled', 'configuration_changed', 'cancelled')
        return None, 'cancelled'
    if (
        int(settings['config_version']) != int(current['config_version'])
        or current['send_consent_config_version'] is None
        or int(current['send_consent_config_version']) != int(settings['config_version'])
    ):
        _worker_cancel(c, current, 'cancelled', 'configuration_changed', 'cancelled')
        return None, 'cancelled'
    if (
        current['send_consent_manifest_sha256'] is None
        or current['send_consent_manifest_sha256'] != current['manifest_sha256']
        or str(current['send_consent_by']) != str(current['creator_id'])
        or current['send_consent_at'] is None
    ):
        _worker_cancel(c, current, 'cancelled', 'consent_changed', 'cancelled')
        return None, 'cancelled'
    if (
        not current['manifest_sha256']
        or not 1 <= int(current['duration_ms']) <= MAX_DURATION_MS
        or not 1 <= int(current['total_bytes']) <= MAX_TOTAL_BYTES
    ):
        _worker_cancel(c, current, 'failed', 'integrity_failed', 'failed')
        return None, 'cancelled'
    if not check_parts:
        return current, 'ok'
    parts = c.execute(
        '''SELECT ordinal,object_key,bytes,sha256,encryption_meta
           FROM meeting_parts
           WHERE workspace_id=%s AND recording_id=%s
             AND cleanup_state='active' AND attached
           ORDER BY ordinal''',
        (current['workspace_id'], current['id']),
    ).fetchall()
    if not parts or len(parts) > MAX_PARTS:
        _worker_cancel(c, current, 'failed', 'integrity_failed', 'failed')
        return None, 'cancelled'
    hasher = hashlib.sha256()
    total = 0
    for index, part in enumerate(parts):
        ordinal = int(part['ordinal'])
        size = int(part['bytes'])
        if (
            ordinal != index
            or not 1 <= size <= MAX_PART_BYTES
            or not _HEX64_RE.fullmatch(part['sha256'])
        ):
            _worker_cancel(c, current, 'failed', 'integrity_failed', 'failed')
            return None, 'cancelled'
        hasher.update(f'{ordinal}:{size}:{part["sha256"]}\n'.encode('ascii'))
        total += size
    if total != int(current['total_bytes']) or hasher.hexdigest() != current['manifest_sha256']:
        _worker_cancel(c, current, 'failed', 'integrity_failed', 'failed')
        return None, 'cancelled'
    return {
        'recording': dict(current),
        'settings': dict(settings),
        'parts': [dict(part) for part in parts],
    }, 'ok'


def _worker_preflight(workspace_id, recording_id, claim):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        recording = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s FOR UPDATE''',
            (workspace_id, recording_id),
        ).fetchone()
        if (
            not recording
            or recording['state'] != 'processing'
            or str(recording['claim_token']) != str(claim)
        ):
            return None, 'fenced'
        return _verify_worker_access(c, recording)


def _mark_sending_and_verify(context):
    recording = context['recording']
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        row = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s FOR UPDATE''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()
        if (
            not row
            or row['state'] != 'processing'
            or str(row['claim_token']) != str(recording['claim_token'])
        ):
            return False, 'fenced'
        verified, status = _verify_worker_access(c, row)
        if status != 'ok':
            return False, status
        if (any(verified['settings'][field] != context['settings'][field]
                for field in ('api_key_ciphertext', 'api_key_version', 'api_key_key_id'))
                or row['manifest_sha256'] != recording['manifest_sha256']
                or row['wrapped_audio_key'] != recording['wrapped_audio_key']):
            _worker_cancel(c, row, 'cancelled', 'configuration_changed', 'cancelled')
            return False, 'cancelled'
        if not _renew_claim(c, row, mark=True):
            return False, 'fenced'
        context['recording'] = verified['recording']
        context['settings'] = verified['settings']
        context['parts'] = verified['parts']
        return True, 'marked'


def _record_delivery_failure(recording, code):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        row = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s FOR UPDATE''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()
        if (
            not row
            or row['state'] != 'processing'
            or str(row['claim_token']) != str(recording['claim_token'])
            or not row['wrapped_audio_key']
        ):
            return
        if row['sending_started_at'] is None:
            _set_claim_failure(c, row, code)
            return
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='outcome_unknown', error_code='delivery_unknown',
                 claim_token=NULL, lease_until=NULL, revision=revision+1
               WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
            (row['workspace_id'], row['id'], row['claim_token']),
        )


def _mark_failed(recording, code):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        row = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s FOR UPDATE''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()
        if (
            not row
            or row['state'] != 'processing'
            or str(row['claim_token']) != str(recording['claim_token'])
            or not row['wrapped_audio_key']
        ):
            return
        _worker_cancel(c, row, 'failed', code, 'failed')


def _commit_ready(recording, segments, labels):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        row = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s FOR UPDATE''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()
        if (
            not row
            or row['state'] != 'processing'
            or str(row['claim_token']) != str(recording['claim_token'])
            or not row['wrapped_audio_key']
            or row['sending_started_at'] is None
            or row['lease_until'] is None
            or not _future(row['lease_until'])
        ):
            return False
        verified, status = _verify_worker_access(c, row)
        if status != 'ok':
            return False
        _enqueue_parts_and_mark(c, row, 'commit')
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='ready', segments=%s::jsonb, speaker_labels=%s::jsonb,
                 wrapped_audio_key='', wrapped_audio_key_id='',
                 wrapped_audio_key_version=NULL, claim_token=NULL,
                 lease_until=NULL, error_code=NULL,
                 draft_expires_at=clock_timestamp()+interval '7 days',
                 revision=revision+1
               WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
            (
                json.dumps(segments, ensure_ascii=False, separators=(',', ':')),
                json.dumps(labels, ensure_ascii=False, separators=(',', ':')),
                row['workspace_id'], row['id'], row['claim_token'],
            ),
        )
        return True


def _normalize_deepgram(payload, duration_ms, diarize):
    if type(payload) is not dict:
        raise _ProviderFailed('response_invalid')
    results = payload.get('results')
    if type(results) is not dict:
        raise _ProviderFailed('response_invalid')
    channels = results.get('channels')
    if type(channels) is not list or not channels:
        raise _ProviderFailed('response_invalid')
    channel = channels[0]
    if type(channel) is not dict:
        raise _ProviderFailed('response_invalid')
    alternatives = channel.get('alternatives')
    if type(alternatives) is not list or not alternatives:
        raise _ProviderFailed('response_invalid')
    alternative = alternatives[0]
    if type(alternative) is not dict:
        raise _ProviderFailed('response_invalid')
    words = alternative.get('words')
    if type(words) is not list:
        raise _ProviderFailed('response_invalid')
    turns = []
    labels = {}
    current = None
    current_start = 0
    current_end = 0
    current_speaker = 0
    previous_word_start = -1
    total_text_bytes = 0

    def flush():
        nonlocal current
        if current is None:
            return
        text = ' '.join(current['words']).strip()
        current = None
        if not text:
            return
        if '\x00' in text:
            raise _ProviderFailed('response_invalid')
        if current_start >= current_end:
            raise _ProviderFailed('response_invalid')
        if len(turns) >= MAX_TURNS:
            raise _ProviderFailed('response_invalid')
        turns.append({
            'speaker_id': str(current_speaker),
            'start_ms': current_start,
            'end_ms': current_end,
            'text': text,
        })
        if str(current_speaker) not in labels:
            labels[str(current_speaker)] = f'Speaker {len(labels) + 1}'

    for word in words:
        if type(word) is not dict:
            raise _ProviderFailed('response_invalid')
        text = word.get('word')
        if type(text) is not str:
            raise _ProviderFailed('response_invalid')
        text = text.strip()
        if not text or '\x00' in text:
            raise _ProviderFailed('response_invalid')
        start = word.get('start')
        end = word.get('end')
        if (
            type(start) not in (int, float)
            or isinstance(start, bool)
            or type(end) not in (int, float)
            or isinstance(end, bool)
            or not math.isfinite(start)
            or not math.isfinite(end)
        ):
            raise _ProviderFailed('response_invalid')
        if start < 0 or end < 0 or end < start:
            raise _ProviderFailed('response_invalid')
        start_ms = int(round(start * 1000))
        end_ms = int(round(end * 1000))
        if start_ms < 0 or end_ms < start_ms or end_ms > duration_ms:
            raise _ProviderFailed('response_invalid')
        if start_ms < previous_word_start:
            raise _ProviderFailed('response_invalid')
        previous_word_start = start_ms
        if diarize:
            speaker = word.get('speaker')
            if type(speaker) is not int or isinstance(speaker, bool) or speaker < 0:
                raise _ProviderFailed('response_invalid')
        else:
            speaker = 0
        if (
            current is None
            or current['speaker'] != speaker
            or start_ms - current['end'] > PAUSE_GAP_MS
        ):
            flush()
            current = {
                'speaker': speaker,
                'start': start_ms,
                'end': end_ms,
                'words': [text],
            }
            current_start = start_ms
            current_end = end_ms
            current_speaker = speaker
        else:
            current['words'].append(text)
            if end_ms > current['end']:
                current['end'] = end_ms
            current_end = current['end']
        total_text_bytes += len(text.encode('utf-8')) + 1
        if total_text_bytes > MAX_TRANSCRIPT_BYTES:
            raise _ProviderFailed('response_invalid')
    flush()
    if len(turns) > MAX_TURNS:
        raise _ProviderFailed('response_invalid')
    for turn in turns:
        if not (
            type(turn['start_ms']) is int
            and type(turn['end_ms']) is int
            and 0 <= turn['start_ms'] < turn['end_ms'] <= duration_ms
        ):
            raise _ProviderFailed('response_invalid')
    return turns, labels


def _resolve_provider(workspace_id):
    try:
        wid = str(uuid.UUID(str(workspace_id)))
    except (ValueError, TypeError, AttributeError):
        raise _ProviderFailed('configuration') from None
    rule = EndpointRule(
        approval_id=wid,
        host=PROVIDER_HOST,
        port=443,
        scheme='https',
        allowed_paths=frozenset({PROVIDER_PATH}),
    )

    def resolver(hostname, port):
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        return [info[4][0] for info in infos]

    try:
        allowlist = EndpointAllowlist([rule])
        return allowlist.validate_url(
            f'https://{PROVIDER_HOST}{PROVIDER_PATH}',
            approval_id=wid,
            resolver=resolver,
        )
    except (SecurityError, ValueError, TypeError):
        raise _ProviderFailed('endpoint_blocked') from None


class _ProviderResponse(http.client.HTTPResponse):
    def _read_and_discard_trailer(self):
        # HTTPResponse normally accepts EOF in place of the final CRLF.
        for _ in range(100):
            line = self.fp.readline(8193)
            if line == b'\r\n':
                return
            if not line.endswith(b'\r\n') or len(line) > 8192:
                break
        raise http.client.IncompleteRead(b'')


class _PinnedConnection:
    def __init__(self, validated, holder):
        self.validated = validated
        self.holder = holder
        self.raw_socket = None
        self.tls_socket = None
        self.conn = None

    def open(self, deadline, abort_event):
        pinned_ip = self.validated.resolved_ips[0]
        try:
            address = ipaddress.ip_address(pinned_ip)
        except ValueError:
            raise _ProviderFailed('endpoint_blocked') from None
        family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
        if time.monotonic() >= deadline or abort_event.is_set():
            raise _WorkerAborted()
        try:
            self.raw_socket = socket.socket(family, socket.SOCK_STREAM)
        except OSError:
            raise _ProviderUncertain() from None
        self.holder.add(self.raw_socket)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _WorkerAborted()
        try:
            self.raw_socket.settimeout(min(CONNECT_TIMEOUT_SECONDS, remaining))
            self.raw_socket.connect((pinned_ip, 443))
        except TimeoutError:
            raise _ProviderUncertain() from None
        except OSError:
            raise _ProviderUncertain() from None
        if time.monotonic() >= deadline or abort_event.is_set():
            raise _WorkerAborted()
        try:
            peer_ip = self.raw_socket.getpeername()[0]
            verified_peer = self.validated.verify_peer_ip(peer_ip)
        except (SecurityError, OSError, TypeError, IndexError):
            raise _ProviderFailed('endpoint_blocked') from None
        if verified_peer != pinned_ip:
            raise _ProviderFailed('endpoint_blocked')
        try:
            context = ssl.create_default_context()
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _WorkerAborted()
            self.raw_socket.settimeout(min(CONNECT_TIMEOUT_SECONDS, remaining))
            self.tls_socket = context.wrap_socket(
                self.raw_socket, server_hostname=PROVIDER_HOST,
            )
        except _WorkerAborted:
            raise
        except (ssl.SSLError, OSError, ValueError):
            raise _ProviderUncertain() from None
        self.holder.add(self.tls_socket)
        self.conn = http.client.HTTPSConnection(
            PROVIDER_HOST, 443, context=context, timeout=READ_TIMEOUT_SECONDS,
        )
        self.conn.response_class = _ProviderResponse
        self.conn.sock = self.tls_socket
        self.conn.auto_open = 0
        return self.conn


def _send_part(connection, recording, plaintext, abort_event, deadline):
    with memoryview(plaintext) as view:
        for offset in range(0, len(view), 65536):
            if abort_event.is_set() or time.monotonic() >= deadline:
                raise _WorkerAborted()
            policy_version = _sender_live(recording)
            if policy_version is None:
                raise _WorkerAborted()
            # A global version change may concern a different workspace. Recheck
            # this recording before deciding to abandon a paid transfer.
            with db() as c:
                live = c.execute(
                    '''SELECT version FROM access_version WHERE id=1 AND EXISTS (
                         SELECT 1 FROM meeting_recordings
                         WHERE workspace_id=%s AND id=%s AND claim_token=%s
                           AND state='processing' AND wrapped_audio_key<>''
                           AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()
                       )''',
                    (recording['workspace_id'], recording['id'], recording['claim_token']),
                ).fetchone()
            if not live or (live['version'] != policy_version and _sender_live(recording) is None):
                raise _WorkerAborted()
            remaining = deadline - time.monotonic()
            if remaining <= 0 or abort_event.is_set():
                raise _WorkerAborted()
            connection.tls_socket.settimeout(min(READ_TIMEOUT_SECONDS, remaining))
            with view[offset:offset + 65536] as chunk:
                connection.conn.send(chunk)


def _stream_transcription(context, validated, api_key, key, abort_event, holder, deadline):
    recording = context['recording']
    diarize = bool(recording['diarize'])
    target = PROVIDER_TARGET_DIARIZED if diarize else PROVIDER_TARGET_PLAIN
    connection = _PinnedConnection(validated, holder)
    response_body = None
    response = None
    try:
        conn = connection.open(deadline, abort_event)
        if abort_event.is_set():
            raise _WorkerAborted()
        if time.monotonic() >= deadline:
            raise _ProviderUncertain()
        try:
            key_text = bytes(api_key).decode('ascii')
        except UnicodeDecodeError:
            raise _ProviderFailed('credential_unreadable') from None
        try:
            conn.putrequest(
                'POST', target, skip_host=True, skip_accept_encoding=True,
            )
            conn.putheader('Host', PROVIDER_HOST)
            conn.putheader('Content-Type', FORMATS[recording['format']])
            conn.putheader('Content-Length', str(int(recording['total_bytes'])))
            conn.putheader('Authorization', f'Token {key_text}')
            conn.putheader('Accept', 'application/json')
            conn.putheader('Accept-Encoding', 'identity')
            conn.putheader('Connection', 'close')
            # putheader only buffers. Commit the marker after TLS and immediately
            # before endheaders can send the credential or any other request byte.
            if not _mark_sending_and_verify(context)[0] or abort_event.is_set():
                raise _WorkerAborted()
            recording = context['recording']
            tls_socket = connection.tls_socket
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _ProviderUncertain()
            tls_socket.settimeout(min(READ_TIMEOUT_SECONDS, remaining))
            conn.endheaders()
        except _WorkerAborted:
            raise
        except (ssl.SSLError, OSError, http.client.HTTPException, ValueError):
            raise _ProviderUncertain() from None
        gcm = AESGCM(bytes(key))
        timeout = min(READ_TIMEOUT_SECONDS, max(0.001, deadline - time.monotonic()))
        client = s3(config=Config(connect_timeout=timeout, read_timeout=timeout,
                                  retries={'total_max_attempts': 1}))
        for part in context['parts']:
            if abort_event.is_set():
                raise _WorkerAborted()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _ProviderUncertain()
            try:
                encrypted = _s3_get_bounded(
                    client, part['object_key'], MAX_PART_BYTES + 28,
                )
            except Exception:
                raise _ProviderUncertain() from None
            plaintext = None
            try:
                if len(encrypted) < 12 + 16:
                    raise _ProviderFailed('integrity_failed')
                body_nonce = bytes(encrypted[:12])
                meta = part['encryption_meta']
                if (
                    type(meta) is not dict
                    or meta.get('nonce_hex') != body_nonce.hex()
                ):
                    raise _ProviderFailed('integrity_failed')
                try:
                    decrypted = gcm.decrypt(
                        body_nonce,
                        bytes(encrypted[12:]),
                        _part_aad(
                            recording['workspace_id'],
                            recording['id'],
                            int(part['ordinal']),
                        ),
                    )
                except Exception:
                    raise _ProviderFailed('integrity_failed') from None
                plaintext = bytearray(decrypted)
                del decrypted
                if (
                    len(plaintext) != int(part['bytes'])
                    or hashlib.sha256(plaintext).hexdigest() != part['sha256']
                ):
                    raise _ProviderFailed('integrity_failed')
                _send_part(connection, recording, plaintext, abort_event, deadline)
            finally:
                if plaintext is not None:
                    scrub_bytearray(plaintext)
                scrub_bytearray(encrypted)
        remaining = deadline - time.monotonic()
        if remaining <= 0 or abort_event.is_set():
            raise _WorkerAborted() if abort_event.is_set() else _ProviderUncertain()
        connection.tls_socket.settimeout(min(READ_TIMEOUT_SECONDS, remaining))
        try:
            response = conn.getresponse()
        except (ssl.SSLError, OSError, http.client.HTTPException, ValueError):
            raise _ProviderUncertain() from None
        response_sock = getattr(
            getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None,
        )
        status = response.status
        headers = {key.lower(): value for key, value in response.getheaders()}
        try:
            reject_redirect(status, headers)
        except SecurityError:
            raise _ProviderFailed('provider_redirect') from None
        if status != 200:
            raise _ProviderFailed('provider_rejected')
        encoding = headers.get('content-encoding')
        if encoding is not None and encoding.strip().lower() not in ('', 'identity'):
            raise _ProviderFailed('response_invalid')
        content_type = headers.get('content-type')
        if content_type is not None:
            base_type = content_type.split(';', 1)[0].strip().lower()
            if base_type and base_type != 'application/json':
                raise _ProviderFailed('response_invalid')
        lengths = response.headers.get_all('content-length', [])
        transfers = response.headers.get_all('transfer-encoding', [])
        if response.chunked:
            if lengths or len(transfers) != 1:
                raise _ProviderUncertain()
        elif transfers or len(lengths) != 1 or response.length is None:
            raise _ProviderUncertain()
        expected_length = response.length
        response_body = bytearray()
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _ProviderUncertain()
            if response_sock is not None:
                try:
                    response_sock.settimeout(min(READ_TIMEOUT_SECONDS, remaining))
                except OSError:
                    pass
            amount = min(
                8192, MAX_PROVIDER_RESPONSE_BYTES + 1 - len(response_body),
            )
            if amount <= 0:
                raise _ProviderFailed('response_invalid')
            try:
                chunk = response.read(amount)
            except http.client.IncompleteRead:
                raise _ProviderUncertain() from None
            except (ssl.SSLError, OSError, ValueError):
                raise _ProviderUncertain() from None
            if not chunk:
                break
            if len(response_body) + len(chunk) > MAX_PROVIDER_RESPONSE_BYTES:
                raise _ProviderFailed('response_invalid')
            response_body.extend(chunk)
        if expected_length is not None and len(response_body) != expected_length:
            raise _ProviderUncertain()
        if not response_body:
            raise _ProviderFailed('response_invalid')
        try:
            payload = json.loads(
                response_body.decode('utf-8'),
                parse_constant=_reject_json_constant,
            )
        except (UnicodeDecodeError, ValueError, TypeError):
            raise _ProviderFailed('response_invalid') from None
        try:
            segments, labels = _normalize_deepgram(
                payload, int(recording['duration_ms']), diarize,
            )
        except _ProviderFailed:
            raise
        except Exception:
            raise _ProviderFailed('response_invalid') from None
        return segments, labels
    finally:
        if response_body is not None:
            scrub_bytearray(response_body)
        if response is not None:
            try:
                response.close()
            except Exception:
                pass
        try:
            if connection.conn is not None:
                connection.conn.close()
        except Exception:
            pass
        holder.close()


def _renew_claim(c, recording, *, mark=False):
    return c.execute(
        '''UPDATE meeting_recordings SET
             sending_started_at=CASE WHEN %s THEN clock_timestamp() ELSE sending_started_at END,
             lease_until=clock_timestamp()+make_interval(secs=>%s)
           WHERE workspace_id=%s AND id=%s AND claim_token=%s AND state='processing'
             AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()
             AND wrapped_audio_key<>'' AND (NOT %s OR sending_started_at IS NULL)''',
        (mark, LEASE_SECONDS, recording['workspace_id'], recording['id'],
         recording['claim_token'], mark),
    ).rowcount == 1


def _sender_live(recording, *, renew=False):
    with db() as c:
        c.execute("SET LOCAL lock_timeout='2s'")
        c.execute("SET LOCAL statement_timeout='5s'")
        _lock_shared(c)
        row = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE workspace_id=%s AND id=%s AND claim_token=%s
                 AND state='processing' AND (%s OR sending_started_at IS NOT NULL) FOR UPDATE''',
            (recording['workspace_id'], recording['id'], recording['claim_token'], renew),
        ).fetchone()
        if not row or _verify_worker_access(c, row, check_parts=False)[1] != 'ok':
            return None
        if renew and not _renew_claim(c, row):
            return None
        return version(c)


def _heartbeat_loop(recording, stop_event, abort_event, holder, interval, listening):
    digest = hashlib.sha256(str(recording['claim_token']).encode()).hexdigest()
    try:
        with db() as c:
            listener = c.execute('LISTEN meeting_cancel').connection
            listener.commit()  # No transaction or policy lock while waiting.
            listening.set()
            next_renew = time.monotonic() + interval
            while not stop_event.is_set():
                if time.monotonic() >= next_renew:
                    if _sender_live(recording, renew=True) is None:
                        break
                    next_renew = time.monotonic() + interval
                if not _future(recording['expires_at']):
                    break
                if any(event.payload == digest for event in listener.notifies(
                        timeout=0.1, stop_after=1)):
                    break
            else:
                return
    except Exception:
        pass
    abort_event.set()
    holder.close()
    listening.set()


def _process_claimed(claimed):
    recording = claimed['recording']
    context, status = _worker_preflight(
        recording['workspace_id'], recording['id'], recording['claim_token'],
    )
    if status != 'ok':
        return
    api_key = None
    audio_key = None
    stop_event = threading.Event()
    abort_event = threading.Event()
    holder = _SocketHolder()
    heartbeat = None
    deadline = time.monotonic() + PROVIDER_TIMEOUT_SECONDS

    def timeout():
        abort_event.set()
        stop_event.set()
        holder.close()
        # A blocking resolver or SDK call may still own buffers and the slot.
        # Fence its claim now, without releasing those resources prematurely.
        _record_delivery_failure(recording, 'provider_timeout')

    watchdog = threading.Timer(max(0, deadline - time.monotonic()), timeout)
    watchdog.daemon = True
    watchdog.start()
    try:
        try:
            api_envelope = _envelope_from_row(context['settings'])
            if api_envelope is None:
                _record_delivery_failure(context['recording'], 'configuration_changed')
                return
            api_key = decrypt_secret(api_envelope)
            wrapped = EncryptedSecret(
                key_id=context['recording']['wrapped_audio_key_id'],
                version=int(context['recording']['wrapped_audio_key_version']),
                ciphertext=context['recording']['wrapped_audio_key'],
                updated_at=_utc_iso(context['recording']['created_at']),
            )
            audio_key = decrypt_secret(wrapped)
        except LocalCustodyError:
            _record_delivery_failure(context['recording'], 'custody_unavailable')
            return
        try:
            validated = _resolve_provider(context['recording']['workspace_id'])
        except _ProviderFailed as exc:
            _record_delivery_failure(context['recording'], exc.code)
            return
        if abort_event.is_set() or time.monotonic() >= deadline:
            _record_delivery_failure(recording, 'provider_timeout')
            return
        listening = threading.Event()
        heartbeat = threading.Thread(
            target=_heartbeat_loop,
            args=(
                context['recording'], stop_event, abort_event, holder,
                max(0.05, LEASE_SECONDS / 3.0), listening,
            ),
            daemon=True,
        )
        heartbeat.start()
        if not listening.wait(max(0, deadline - time.monotonic())) or abort_event.is_set():
            _record_delivery_failure(recording, 'provider_unavailable')
            return
        try:
            segments, labels = _stream_transcription(
                context, validated, api_key, audio_key, abort_event, holder, deadline,
            )
            if abort_event.is_set() or time.monotonic() >= deadline:
                raise _ProviderUncertain()
        except _ProviderFailed as exc:
            _mark_failed(context['recording'], exc.code)
            return
        except Exception:
            # Includes cancellation, incomplete framing and uncertain delivery.
            _record_delivery_failure(recording, 'provider_unavailable')
            return
        _commit_ready(context['recording'], segments, labels)
    finally:
        watchdog.cancel()
        watchdog.join()
        stop_event.set()
        holder.close()
        if heartbeat is not None:
            heartbeat.join(timeout=2.0)
        if api_key is not None:
            scrub_bytearray(api_key)
        if audio_key is not None:
            scrub_bytearray(audio_key)


def _cap_backoff(attempts):
    return min(300, 2 ** max(1, attempts))


def expire_meetings(limit=100):
    """SQL-only expiry runs independently of admission and storage latency."""
    expired_audio = 0
    expired_drafts = 0
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='outcome_unknown', error_code='delivery_unknown',
                 claim_token=NULL, lease_until=NULL, revision=revision+1
               WHERE (workspace_id,id) IN (
                 SELECT workspace_id,id FROM meeting_recordings
                 WHERE state='processing' AND lease_until<=clock_timestamp()
                   AND sending_started_at IS NOT NULL FOR UPDATE SKIP LOCKED LIMIT %s)''',
            (limit,),
        )
        stale = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE state='processing' AND lease_until<=clock_timestamp()
                 AND sending_started_at IS NULL
               FOR UPDATE SKIP LOCKED LIMIT %s''',
            (limit,),
        ).fetchall()
        for row in stale:
            _set_claim_failure(c, row, 'lease_expired')
        expiring = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE expires_at<=clock_timestamp() AND wrapped_audio_key<>''
               ORDER BY expires_at FOR UPDATE SKIP LOCKED LIMIT %s''',
            (limit,),
        ).fetchall()
        for row in expiring:
            _notify_cancel(c, row)
            _enqueue_parts_and_mark(c, row, 'expired')
            c.execute(
                '''UPDATE meeting_recordings SET
                     state='expired', error_code='audio_expired',
                     wrapped_audio_key='', wrapped_audio_key_id='',
                     wrapped_audio_key_version=NULL, claim_token=NULL,
                     lease_until=NULL, segments='[]'::jsonb,
                     speaker_labels='{}'::jsonb, revision=revision+1
                   WHERE workspace_id=%s AND id=%s''',
                (row['workspace_id'], row['id']),
            )
            expired_audio += 1
        c.execute(
            '''SELECT meeting_queue_cleanup(object_key, workspace_id, 'orphan', attached)
               FROM meeting_parts WHERE cleanup_state='pending_delete'
                 AND NOT EXISTS (
                   SELECT 1 FROM meeting_cleanup_ledger l
                   WHERE l.object_key=meeting_parts.object_key
                     AND (meeting_parts.attached OR l.reconcile_until IS NOT NULL)
                 )
               LIMIT %s''',
            (limit,),
        )
        # The part trigger preserves the key only if this reservation is removed.
        c.execute(
            '''DELETE FROM meeting_parts WHERE object_key IN (
                 SELECT object_key FROM meeting_parts
                 WHERE NOT attached AND cleanup_state='active'
                   AND created_at < clock_timestamp() - interval '1 hour'
                 FOR UPDATE SKIP LOCKED LIMIT %s)''',
            (limit,),
        )
        drafts = c.execute(
            '''SELECT * FROM meeting_recordings
               WHERE state='ready' AND draft_expires_at<=clock_timestamp()
               ORDER BY draft_expires_at FOR UPDATE SKIP LOCKED LIMIT %s''',
            (limit,),
        ).fetchall()
        for row in drafts:
            if row['wrapped_audio_key']:
                _enqueue_parts_and_mark(c, row, 'expired')
            c.execute(
                '''UPDATE meeting_recordings SET
                     state='expired', segments='[]'::jsonb,
                     speaker_labels='{}'::jsonb, wrapped_audio_key='',
                     wrapped_audio_key_id='', wrapped_audio_key_version=NULL,
                     claim_token=NULL, lease_until=NULL, revision=revision+1
                   WHERE workspace_id=%s AND id=%s''',
                (row['workspace_id'], row['id']),
            )
            expired_drafts += 1
    return {'expired_audio': expired_audio, 'expired_drafts': expired_drafts}


def _meeting_versions(client, key):
    if not key.startswith('meetings/'):
        raise _IntegrityError()
    markers = {}
    seen = set()
    while True:
        page = client.list_object_versions(Bucket='wiki', Prefix=key, **markers)
        for group in ('Versions', 'DeleteMarkers'):
            for entry in page.get(group, ()):
                if entry['Key'] == key:
                    if not entry['VersionId']:
                        raise _IntegrityError()
                    yield entry['VersionId']
        if page['IsTruncated'] is False:
            return
        cursor = (page['NextKeyMarker'], page.get('NextVersionIdMarker'))
        if not cursor[0] or cursor in seen:
            raise _IntegrityError()
        seen.add(cursor)
        markers = {'KeyMarker': cursor[0]}
        if cursor[1]:
            markers['VersionIdMarker'] = cursor[1]


def delete_meeting_objects(limit=100):
    cleanup_items = []
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        claimed_ledger = c.execute(
            '''SELECT id,object_key,attempts,reconcile_until>clock_timestamp() AS recheck,
                      cleanup_token IS NULL AS first_check
               FROM meeting_cleanup_ledger
               WHERE deleted_at IS NULL AND next_try<=clock_timestamp()
               ORDER BY next_try, id
               FOR UPDATE SKIP LOCKED LIMIT %s''',
            (limit,),
        ).fetchall()
        note_keys = [
            item['object_key'] for item in claimed_ledger
            if item['object_key'].startswith('notes/')
        ]
        protected_note_keys = set()
        for key in set(note_keys):
            if (
                '..' in key
                or c.execute(
                    'SELECT 1 FROM versions WHERE object_key=%s', (key,),
                ).fetchone()
            ):
                protected_note_keys.add(key)
        for item in claimed_ledger:
            if (
                item['object_key'].startswith('notes/')
                and item['object_key'] in protected_note_keys
            ):
                c.execute(
                    '''UPDATE meeting_cleanup_ledger SET
                         deleted_at=clock_timestamp(), cleanup_token=NULL
                       WHERE id=%s AND deleted_at IS NULL''',
                    (item['id'],),
                )
                continue
            token = uuid.uuid4()
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     cleanup_token=%s, next_try=clock_timestamp()+interval '60 seconds'
                   WHERE id=%s AND deleted_at IS NULL''',
                (token, item['id']),
            )
            cleanup_items.append({
                'token': token,
                'id': item['id'],
                'object_key': item['object_key'],
                'attempts': int(item['attempts']),
                'recheck': item['recheck'],
                'first_check': item['first_check'],
            })

    ledger_deleted = 0
    ledger_failed = 0
    if cleanup_items:
        client = None
        try:
            client = s3(config=Config(connect_timeout=CONNECT_TIMEOUT_SECONDS,
                                      read_timeout=READ_TIMEOUT_SECONDS,
                                      retries={'total_max_attempts': 1}))
        except Exception:
            client = None
        outcomes = []
        for item in cleanup_items:
            try:
                if client is None:
                    raise RuntimeError('storage_unavailable')
                key = item['object_key']
                if key.startswith('notes/'):
                    # Write-ahead obligations get a reconcile window for active
                    # writes and late SDK retries; never delete during it unless
                    # a committed-reference guard already closed the obligation.
                    if item['recheck']:
                        outcomes.append((item, 'deferred'))
                        continue
                    # The exact staged key is one-shot (uuid-suffixed) and must
                    # never be deleted while any committed note version references
                    # it. Re-check references after storage enumeration, just
                    # before issuing exact VersionId deletes.
                    with db() as check_c:
                        if check_c.execute(
                            'SELECT 1 FROM versions WHERE object_key=%s', (key,),
                        ).fetchone():
                            outcomes.append((item, 'protected'))
                            continue
                    versions = _exact_key_version_ids(client, key)
                    if versions is None:
                        raise _IntegrityError()
                    with db() as check_c:
                        if check_c.execute(
                            'SELECT 1 FROM versions WHERE object_key=%s', (key,),
                        ).fetchone():
                            outcomes.append((item, 'protected'))
                            continue
                    for version_id in versions:
                        client.delete_object(
                            Bucket='wiki', Key=key, VersionId=version_id,
                        )
                    remaining = _exact_key_version_ids(client, key)
                    if remaining is None or remaining:
                        raise _IntegrityError()
                    outcomes.append((item, True))
                else:
                    # Collect before mutating so deleting a page cursor cannot skip versions.
                    for version_id in list(_meeting_versions(client, key)):
                        client.delete_object(Bucket='wiki', Key=key, VersionId=version_id)
                    outcomes.append((item, not any(_meeting_versions(client, key))))
            except Exception:
                outcomes.append((item, False))
        with db() as c:
            c.execute("SET LOCAL lock_timeout='3s'")
            c.execute("SET LOCAL statement_timeout='30s'")
            for item, success in outcomes:
                if success == 'protected':
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             deleted_at=clock_timestamp()
                           WHERE id=%s AND cleanup_token=%s AND deleted_at IS NULL''',
                        (item['id'], item['token']),
                    )
                    continue
                if success == 'deferred':
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             next_try=reconcile_until
                           WHERE id=%s AND cleanup_token=%s
                             AND deleted_at IS NULL
                             AND reconcile_until IS NOT NULL''',
                        (item['id'], item['token']),
                    )
                    continue
                # An absent key may still have a PUT in flight. Only a verified
                # empty listing started after the reconciliation window is final.
                if success and item['recheck']:
                    # Check again on the next sweep before spacing out later probes.
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             next_try=least(reconcile_until, clock_timestamp()+make_interval(secs=>%s))
                           WHERE id=%s AND cleanup_token=%s AND deleted_at IS NULL''',
                        (0 if item['first_check'] else 300, item['id'], item['token']),
                    )
                elif success:
                    completed = c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             deleted_at=clock_timestamp()
                           WHERE id=%s AND cleanup_token=%s AND deleted_at IS NULL''',
                        (item['id'], item['token']),
                    )
                    if not completed.rowcount:
                        continue
                    c.execute(
                        '''UPDATE meeting_parts SET cleanup_state='deleted'
                           WHERE object_key=%s AND cleanup_state='pending_delete' ''',
                        (item['object_key'],),
                    )
                    ledger_deleted += 1
                else:
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             attempts=attempts+1,
                             next_try=clock_timestamp()+make_interval(secs=>%s)
                           WHERE id=%s AND cleanup_token=%s AND deleted_at IS NULL''',
                        (_cap_backoff(item['attempts'] + 1), item['id'], item['token']),
                    )
                    ledger_failed += 1
    return {'ledger_deleted': ledger_deleted, 'ledger_failed': ledger_failed}


def sweep_meetings(limit=100):
    return expire_meetings(limit) | delete_meeting_objects(limit)


def meeting_worker_tick(*, cleanup=True):
    result = sweep_meetings(limit=25) if cleanup else {}
    claimed = _claim_meeting_job()
    if claimed is not None:
        _process_claimed(claimed)
        return True
    return any(result.values())
