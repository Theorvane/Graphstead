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
import math
import os
import re
import secrets
import socket
import ssl
import threading
import time
import uuid
from datetime import datetime, timezone

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse

from .access import AccessScope
from .domain.access import Principal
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


def _now_sql(c):
    return c.execute('SELECT clock_timestamp() AS now').fetchone()['now']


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


def _enqueue_parts_and_mark(c, row, reason):
    parts = c.execute(
        '''SELECT object_key FROM meeting_parts
           WHERE workspace_id=%s AND recording_id=%s AND cleanup_state<>'deleted' ''',
        (row['workspace_id'], row['id']),
    ).fetchall()
    for part in parts:
        c.execute(
            '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
               VALUES(%s,%s,%s) ON CONFLICT(object_key) DO NOTHING''',
            (part['object_key'], row['workspace_id'], reason),
        )
    c.execute(
        '''UPDATE meeting_parts SET cleanup_state='pending_delete'
           WHERE workspace_id=%s AND recording_id=%s AND cleanup_state='active' ''',
        (row['workspace_id'], row['id']),
    )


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
            return await asyncio.to_thread(
                _upload_part_sync, scope, mid, ordinal_int, raw,
            )
        finally:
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
        return await asyncio.to_thread(_finalize_recording, scope, mid, duration)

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
            parts = c.execute(
                '''SELECT object_key FROM meeting_parts
                   WHERE workspace_id=%s AND recording_id=%s''',
                (recording['workspace_id'], recording['id']),
            ).fetchall()
            for part in parts:
                c.execute(
                    '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                       VALUES(%s,%s,'cancelled') ON CONFLICT(object_key) DO NOTHING''',
                    (part['object_key'], recording['workspace_id']),
                )
            deleted = c.execute(
                '''DELETE FROM meeting_recordings
                   WHERE workspace_id=%s AND id=%s RETURNING id''',
                (recording['workspace_id'], recording['id']),
            ).fetchone()
            if not deleted:
                _fail(404, 'Meeting not found or outside permitted scope')
            return {'ok': True, 'id': str(deleted['id'])}


# ---------------------------------------------------------------------------
# Part upload and finalize helpers
# ---------------------------------------------------------------------------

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
        total = c.execute(
            '''SELECT coalesce(sum(bytes),0) AS n FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state IN ('active','pending_delete')''',
            (recording['workspace_id'], recording['id']),
        ).fetchone()['n']
        if int(total) + length > MAX_TOTAL_BYTES:
            _fail(413, 'meeting_too_large')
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
    write_attempted = False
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
            write_attempted = True
            client = s3()
            client.put_object(
                Bucket='wiki',
                Key=reservation['object_key'],
                Body=bytes(encrypted_body),
                ContentType='application/octet-stream',
            )
        except Exception:
            _drop_unattached_part(
                reservation['workspace_id'], reservation['recording_id'],
                ordinal, reservation['object_key'], enqueue_ledger=True,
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
    except _RecordingChanged:
        _drop_unattached_part(
            reservation['workspace_id'], reservation['recording_id'],
            ordinal, reservation['object_key'], enqueue_ledger=True,
        )
        _fail(409, 'meeting_recording_changed')
    except HTTPException:
        _drop_unattached_part(
            reservation['workspace_id'], reservation['recording_id'],
            ordinal, reservation['object_key'], enqueue_ledger=True,
        )
        raise


def _drop_unattached_part(workspace_id, recording_id, ordinal, object_key, *, enqueue_ledger):
    with db() as c:
        c.execute(
            '''DELETE FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s
                 AND object_key=%s AND NOT attached''',
            (workspace_id, recording_id, ordinal, object_key),
        )
        if enqueue_ledger:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan') ON CONFLICT(object_key) DO NOTHING''',
                (object_key, workspace_id),
            )


def _finalize_recording(scope, mid, duration_ms):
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
                finally:
                    if plaintext is not None:
                        scrub_bytearray(plaintext)
                    scrub_bytearray(encrypted)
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
            and int(recording['duration_ms']) == duration_ms
            and int(recording['total_bytes']) == total
        ):
            return _recording_public(recording)
        updated = c.execute(
            '''UPDATE meeting_recordings SET
                 state='sealed', total_bytes=%s, duration_ms=%s,
                 manifest_sha256=%s, error_code=NULL, revision=revision+1
               WHERE workspace_id=%s AND id=%s RETURNING *''',
            (total, duration_ms, manifest, recording['workspace_id'], recording['id']),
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
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='outcome_unknown', error_code='delivery_unknown',
                 claim_token=NULL, lease_until=NULL, revision=revision+1
               WHERE state='processing' AND lease_until<=clock_timestamp()
                 AND sending_started_at IS NOT NULL''',
        )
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
        parts = c.execute(
            '''SELECT ordinal,object_key,bytes,sha256,encryption_meta
               FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' AND attached
               ORDER BY ordinal''',
            (updated['workspace_id'], updated['id']),
        ).fetchall()
        return {
            'recording': dict(updated),
            'parts': [dict(part) for part in parts],
        }


def _verify_worker_access(c, recording):
    scope = AccessScope(
        Principal(str(recording['creator_id']), str(recording['workspace_id'])),
    )
    _base_member(c, scope)
    _live_note(c, scope, recording['note_id'])
    current = c.execute(
        '''SELECT * FROM meeting_recordings
           WHERE workspace_id=%s AND id=%s FOR UPDATE''',
        (recording['workspace_id'], recording['id']),
    ).fetchone()
    if (
        not current
        or current['state'] != 'processing'
        or str(current['claim_token']) != str(recording['claim_token'])
        or not current['wrapped_audio_key']
    ):
        return None, 'fenced'
    if not _future(current['expires_at']):
        _worker_cancel(c, current, 'expired', 'audio_expired', 'expired')
        return None, 'cancelled'
    settings = _get_settings(c, current['workspace_id'])
    if settings is None or not settings['enabled'] or not _valid_settings_row(settings):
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
        result, status = _verify_worker_access(c, recording)
        if status != 'ok':
            return None, status
        return result, 'ok'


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
        c.execute(
            '''UPDATE meeting_recordings SET
                 sending_started_at=clock_timestamp(),
                 lease_until=clock_timestamp()+make_interval(secs=>%s)
               WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
            (LEASE_SECONDS, row['workspace_id'], row['id'], row['claim_token']),
        )
        context['recording'] = verified['recording']
        context['settings'] = verified['settings']
        context['parts'] = verified['parts']
        return True, 'marked'


def _record_presend_failure(recording, code):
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
            or row['sending_started_at'] is not None
        ):
            return
        _set_claim_failure(c, row, code)


def _mark_outcome_unknown(recording):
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


def _mark_expired_after_abort(recording):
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
        if not _future(row['expires_at']):
            _worker_cancel(c, row, 'expired', 'audio_expired', 'expired')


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
        attached_parts = c.execute(
            '''SELECT object_key FROM meeting_parts
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' AND attached''',
            (row['workspace_id'], row['id']),
        ).fetchall()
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
        c.execute(
            '''UPDATE meeting_parts SET cleanup_state='pending_delete'
               WHERE workspace_id=%s AND recording_id=%s
                 AND cleanup_state='active' ''',
            (row['workspace_id'], row['id']),
        )
        for part in attached_parts:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'commit') ON CONFLICT(object_key) DO NOTHING''',
                (part['object_key'], row['workspace_id']),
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
        self.conn.sock = self.tls_socket
        self.conn.auto_open = 0
        return self.conn


def _stream_transcription(context, validated, api_key, key, abort_event, holder):
    recording = context['recording']
    parts = context['parts']
    diarize = bool(recording['diarize'])
    target = PROVIDER_TARGET_DIARIZED if diarize else PROVIDER_TARGET_PLAIN
    deadline = time.monotonic() + PROVIDER_TIMEOUT_SECONDS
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
        client = s3()
        for part in parts:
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
                offset = 0
                view = memoryview(plaintext)
                try:
                    while offset < len(view):
                        if abort_event.is_set():
                            raise _WorkerAborted()
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise _ProviderUncertain()
                        tls_socket.settimeout(min(READ_TIMEOUT_SECONDS, remaining))
                        chunk = view[offset:offset + 65536]
                        try:
                            try:
                                conn.send(chunk)
                            except (ssl.SSLError, OSError, http.client.HTTPException, ValueError):
                                raise _ProviderUncertain() from None
                            offset += len(chunk)
                        finally:
                            chunk.release()
                finally:
                    view.release()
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


def _heartbeat_loop(recording, stop_event, abort_event, holder, interval):
    while not stop_event.wait(interval):
        try:
            with db() as c:
                c.execute("SET LOCAL lock_timeout='2s'")
                c.execute("SET LOCAL statement_timeout='5s'")
                row = c.execute(
                    '''SELECT state,claim_token,wrapped_audio_key,expires_at,
                              lease_until<=clock_timestamp() AS expired
                       FROM meeting_recordings
                       WHERE workspace_id=%s AND id=%s''',
                    (recording['workspace_id'], recording['id']),
                ).fetchone()
                if (
                    not row
                    or row['state'] != 'processing'
                    or str(row['claim_token']) != str(recording['claim_token'])
                    or not row['wrapped_audio_key']
                    or not _future(row['expires_at'])
                ):
                    abort_event.set()
                    holder.close()
                    return
                c.execute(
                    '''UPDATE meeting_recordings SET
                         lease_until=clock_timestamp()+make_interval(secs=>%s)
                       WHERE workspace_id=%s AND id=%s AND claim_token=%s''',
                    (
                        LEASE_SECONDS, recording['workspace_id'],
                        recording['id'], recording['claim_token'],
                    ),
                )
        except Exception:
            abort_event.set()
            holder.close()
            return


def _process_claimed(claimed):
    recording = claimed['recording']
    context, status = _worker_preflight(
        recording['workspace_id'], recording['id'], recording['claim_token'],
    )
    if status != 'ok' or context is None:
        return
    api_key = None
    audio_key = None
    stop_event = threading.Event()
    abort_event = threading.Event()
    holder = _SocketHolder()
    heartbeat = None
    try:
        try:
            api_envelope = _envelope_from_row({
                'api_key_present': context['settings']['api_key_present'],
                'api_key_ciphertext': context['settings']['api_key_ciphertext'],
                'api_key_version': context['settings']['api_key_version'],
                'api_key_key_id': context['settings']['api_key_key_id'],
                'updated_at': context['settings']['updated_at'],
            })
            if api_envelope is None:
                _record_presend_failure(context['recording'], 'configuration_changed')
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
            _record_presend_failure(context['recording'], 'custody_unavailable')
            return
        try:
            validated = _resolve_provider(context['recording']['workspace_id'])
        except _ProviderFailed as exc:
            _record_presend_failure(context['recording'], exc.code)
            return
        marked, marker_status = _mark_sending_and_verify(context)
        if not marked:
            return
        heartbeat = threading.Thread(
            target=_heartbeat_loop,
            args=(
                context['recording'], stop_event, abort_event, holder,
                max(0.05, LEASE_SECONDS / 3.0),
            ),
            daemon=True,
        )
        heartbeat.start()
        try:
            segments, labels = _stream_transcription(
                context, validated, api_key, audio_key, abort_event, holder,
            )
        except _WorkerAborted:
            _mark_expired_after_abort(context['recording'])
            return
        except _ProviderFailed as exc:
            _mark_failed(context['recording'], exc.code)
            return
        except _ProviderUncertain:
            _mark_outcome_unknown(context['recording'])
            return
        except Exception:
            _mark_outcome_unknown(context['recording'])
            return
        finally:
            stop_event.set()
            holder.close()
            if heartbeat is not None:
                heartbeat.join(timeout=2.0)
        _commit_ready(context['recording'], segments, labels)
    finally:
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


def sweep_meetings(limit=100):
    """Best-effort bounded cleanup of expired audio, drafts, orphans and leases."""
    if not _env_enabled():
        return {'expired_audio': 0, 'expired_drafts': 0, 'ledger_deleted': 0, 'ledger_failed': 0}
    expired_audio = 0
    expired_drafts = 0
    cleanup_items = []
    with db() as c:
        c.execute("SET LOCAL lock_timeout='3s'")
        c.execute("SET LOCAL statement_timeout='30s'")
        _lock_shared(c)
        c.execute(
            '''UPDATE meeting_recordings SET
                 state='outcome_unknown', error_code='delivery_unknown',
                 claim_token=NULL, lease_until=NULL, revision=revision+1
               WHERE state='processing' AND lease_until<=clock_timestamp()
                 AND sending_started_at IS NOT NULL''',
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
        orphan_parts = c.execute(
            '''SELECT * FROM meeting_parts
               WHERE cleanup_state='pending_delete'
                 AND NOT EXISTS (
                   SELECT 1 FROM meeting_cleanup_ledger l
                   WHERE l.object_key=meeting_parts.object_key
                 )
               LIMIT %s''',
            (limit,),
        ).fetchall()
        for part in orphan_parts:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan') ON CONFLICT(object_key) DO NOTHING''',
                (part['object_key'], part['workspace_id']),
            )
        stale_unattached = c.execute(
            '''SELECT * FROM meeting_parts
               WHERE NOT attached AND cleanup_state='active'
                 AND created_at < clock_timestamp() - interval '1 hour'
               LIMIT %s''',
            (limit,),
        ).fetchall()
        for part in stale_unattached:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan') ON CONFLICT(object_key) DO NOTHING''',
                (part['object_key'], part['workspace_id']),
            )
            c.execute(
                '''DELETE FROM meeting_parts
                   WHERE workspace_id=%s AND recording_id=%s AND ordinal=%s
                     AND NOT attached''',
                (part['workspace_id'], part['recording_id'], part['ordinal']),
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
        claimed_ledger = c.execute(
            '''SELECT id,object_key,attempts FROM meeting_cleanup_ledger
               WHERE deleted_at IS NULL AND next_try<=clock_timestamp()
               ORDER BY next_try, id
               FOR UPDATE SKIP LOCKED LIMIT %s''',
            (limit,),
        ).fetchall()
        for item in claimed_ledger:
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     next_try=clock_timestamp()+interval '60 seconds'
                   WHERE id=%s AND deleted_at IS NULL''',
                (item['id'],),
            )
            cleanup_items.append({
                'id': item['id'],
                'object_key': item['object_key'],
                'attempts': int(item['attempts']),
            })

    ledger_deleted = 0
    ledger_failed = 0
    if cleanup_items:
        client = None
        try:
            client = s3()
        except Exception:
            client = None
        outcomes = []
        for item in cleanup_items:
            try:
                if client is None:
                    raise RuntimeError('storage_unavailable')
                client.delete_object(Bucket='wiki', Key=item['object_key'])
                outcomes.append((item, True))
            except Exception:
                outcomes.append((item, False))
        with db() as c:
            c.execute("SET LOCAL lock_timeout='3s'")
            c.execute("SET LOCAL statement_timeout='30s'")
            for item, success in outcomes:
                if success:
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             deleted_at=clock_timestamp()
                           WHERE id=%s AND deleted_at IS NULL''',
                        (item['id'],),
                    )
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
                           WHERE id=%s AND deleted_at IS NULL''',
                        (_cap_backoff(item['attempts'] + 1), item['id']),
                    )
                    ledger_failed += 1
    return {
        'expired_audio': expired_audio,
        'expired_drafts': expired_drafts,
        'ledger_deleted': ledger_deleted,
        'ledger_failed': ledger_failed,
    }


def meeting_worker_tick():
    if not _env_enabled():
        return False
    try:
        claimed = _claim_meeting_job()
    except Exception:
        return False
    if claimed is not None:
        _process_claimed(claimed)
        return True
    result = sweep_meetings(limit=25)
    return any(result.values())
