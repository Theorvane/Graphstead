"""Default-off owner-scoped voice dictation settings and transcription API.

Only settings metadata is stored. API keys use local_custody envelopes; audio
and transcripts are streamed in memory, never persisted, and scrubbed on exit.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.client
import ipaddress
import json
import re
import secrets
import socket
import ssl
import threading
import time
import uuid
from datetime import timezone
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request

from .infra.storage import db
from .llm.local_custody import (
    EncryptedSecret,
    LocalCustodyError,
    decrypt_secret,
    encrypt_secret,
    needs_key_rotation,
    rotate_secret,
    scrub_bytearray,
)
from .llm.security import (
    EndpointAllowlist,
    EndpointRule,
    SecurityError,
    reject_redirect,
)
from .workspace_api import mutation

_MODEL_RE = re.compile(r'^[A-Za-z0-9_./:-]{1,128}$')
_LANGUAGES = frozenset({'auto', 'ko', 'en'})
_UPDATE_FIELDS = frozenset({
    'enabled',
    'base_url',
    'model',
    'language',
    'api_key',
    'clear_api_key',
})
_SELECT_FIELDS = (
    'enabled,base_url,model,language,api_key_ciphertext,api_key_version,'
    'api_key_key_id,api_key_present,updated_at'
)
_MAX_JSON_BODY_BYTES = 16 * 1024
_MAX_AUDIO_BYTES = 4 * 1024 * 1024
_MAX_PROVIDER_RESPONSE_BYTES = 256 * 1024
_MAX_TRANSCRIPT_BYTES = 64 * 1024
_UPLOAD_TIMEOUT_SECONDS = 30.0
_CONNECT_TIMEOUT_SECONDS = 5.0
_READ_TIMEOUT_SECONDS = 30.0
_PROVIDER_OVERALL_TIMEOUT_SECONDS = 60.0
_PROVIDER_CLEANUP_GRACE_SECONDS = 1.0
MAX_CONCURRENT_TRANSCRIPTIONS = 4
_TRANSCRIPTION_PATH = '/v1/audio/transcriptions'
_AUDIO_TYPES = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'mp4',
    'audio/wav': 'wav',
}

_ADMISSION_LOCK = threading.Lock()
_ACTIVE_TRANSCRIPTIONS = 0
_DEFERRED_PROVIDER_TASKS = set()


def _fail(status_code: int, detail: str):
    error = HTTPException(status_code, detail)
    try:
        raise error from None
    except HTTPException:
        error.__cause__ = None
        error.__context__ = None
        raise


def _custody_fail(exc: LocalCustodyError):
    _fail(exc.status_code, exc.code)


def _canonical_base_url(raw, workspace_id) -> tuple[str, str]:
    if type(raw) is not str or not 1 <= len(raw) <= 2048:
        _fail(400, 'voice_base_url_invalid')
    if not raw.isascii() or any(ord(ch) <= 0x20 or ord(ch) >= 0x7F for ch in raw):
        _fail(400, 'voice_base_url_invalid')
    if '\\' in raw or '?' in raw or '#' in raw or '@' in raw:
        _fail(400, 'voice_base_url_invalid')
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError:
        _fail(400, 'voice_base_url_invalid')
    host = parts.hostname
    if (
        parts.scheme != 'https'
        or not host
        or parts.username is not None
        or parts.password is not None
        or port is not None
        or parts.netloc != host
        or parts.path not in ('', '/v1')
        or raw != f'https://{host}{parts.path}'
    ):
        _fail(400, 'voice_base_url_invalid')
    try:
        wid = str(uuid.UUID(str(workspace_id)))
    except (ValueError, TypeError, AttributeError):
        _fail(400, 'voice_configuration_invalid')
    if wid != str(workspace_id).lower():
        _fail(400, 'voice_configuration_invalid')
    try:
        EndpointRule(
            approval_id=wid,
            host=host,
            port=443,
            scheme='https',
            allowed_paths=frozenset({_TRANSCRIPTION_PATH}),
        ).validate()
    except SecurityError:
        _fail(400, 'voice_base_url_invalid')
    return f'https://{host}/v1', host


def _utc_iso(value) -> str:
    if hasattr(value, 'astimezone'):
        return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    if isinstance(value, str) and value:
        return value
    return '1970-01-01T00:00:00Z'


def _envelope_from_row(row) -> EncryptedSecret | None:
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


def _config_version(row) -> str | None:
    if row is None or row['updated_at'] is None:
        return None
    value = row['updated_at']
    if hasattr(value, 'astimezone'):
        text = value.astimezone(timezone.utc).isoformat(timespec='microseconds')
    else:
        text = str(value)
    return hashlib.sha256(('voice-config-v1\0' + text).encode('utf-8')).hexdigest()[:32]


def _settings_payload(
    enabled,
    base_url,
    model,
    language,
    present,
    version,
    readable,
    needs_rotation,
) -> dict:
    return {
        'enabled': bool(enabled),
        'base_url': base_url,
        'model': model,
        'language': language,
        'api_key_present': bool(present),
        'api_key_version': version,
        'api_key_readable': bool(readable),
        'needs_rotation': bool(needs_rotation),
    }


def _public_settings(row, workspace_id) -> dict:
    if row is None:
        return _settings_payload(False, '', '', 'auto', False, None, False, False)
    base_url = ''
    try:
        if row['base_url']:
            base_url, _host = _canonical_base_url(row['base_url'], workspace_id)
    except HTTPException:
        base_url = ''
    model = row['model']
    if type(model) is not str or not (model == '' or _MODEL_RE.fullmatch(model)):
        model = ''
    language = row['language'] if row['language'] in _LANGUAGES else 'auto'
    present = bool(row['api_key_present'])
    version = row['api_key_version'] if present else None
    if version is not None:
        try:
            version = int(version)
        except (TypeError, ValueError):
            version = None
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
        base_url,
        model,
        language,
        present,
        version,
        readable,
        needs_rotation,
    )


def _reject_json_constant(_value):
    raise ValueError('non-finite JSON constant')


async def _read_json_object(request: Request) -> dict:
    raw = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            if len(raw) + len(chunk) > _MAX_JSON_BODY_BYTES:
                _fail(400, 'voice_configuration_invalid')
            raw.extend(chunk)
        if not raw:
            _fail(400, 'voice_configuration_invalid')
        try:
            decoded = raw.decode('utf-8')
            body = json.loads(decoded, parse_constant=_reject_json_constant)
        except (UnicodeDecodeError, ValueError, TypeError):
            _fail(400, 'voice_configuration_invalid')
        if type(body) is not dict:
            _fail(400, 'voice_configuration_invalid')
        return body
    finally:
        scrub_bytearray(raw)


def _validate_update_payload(body: dict, workspace_id) -> dict:
    if type(body) is not dict or set(body) - _UPDATE_FIELDS:
        _fail(400, 'voice_configuration_invalid')
    for required in ('enabled', 'base_url', 'model'):
        if required not in body:
            _fail(400, 'voice_configuration_invalid')
    enabled = body['enabled']
    if type(enabled) is not bool:
        _fail(400, 'voice_configuration_invalid')
    raw_base_url = body['base_url']
    if type(raw_base_url) is not str:
        _fail(400, 'voice_base_url_invalid')
    if raw_base_url == '':
        canonical_base_url = ''
    else:
        canonical_base_url, _host = _canonical_base_url(raw_base_url, workspace_id)
    model = body['model']
    if type(model) is not str:
        _fail(400, 'voice_model_invalid')
    if model != '' and not _MODEL_RE.fullmatch(model):
        _fail(400, 'voice_model_invalid')
    language = body.get('language', 'auto')
    if type(language) is not str or language not in _LANGUAGES:
        _fail(400, 'voice_configuration_invalid')
    clear_api_key = body.get('clear_api_key', False)
    if type(clear_api_key) is not bool:
        _fail(400, 'voice_configuration_invalid')
    api_key = body.get('api_key', None)
    if api_key is not None:
        if type(api_key) is not str:
            _fail(400, 'voice_api_key_invalid')
        if not 1 <= len(api_key) <= 512:
            _fail(400, 'voice_api_key_invalid')
        if not api_key.isascii() or any(not 0x21 <= ord(ch) <= 0x7E for ch in api_key):
            _fail(400, 'voice_api_key_invalid')
    if clear_api_key and api_key is not None:
        _fail(400, 'voice_configuration_invalid')
    return {
        'enabled': enabled,
        'canonical_base_url': canonical_base_url,
        'model': model,
        'language': language,
        'clear_api_key': clear_api_key,
        'api_key': api_key,
    }


def _upsert_voice(c, values) -> None:
    c.execute(
        '''INSERT INTO voice_settings(
             workspace_id,enabled,base_url,model,language,
             api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,
             updated_at,updated_by
           ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,now(),%s)
           ON CONFLICT(workspace_id) DO UPDATE SET
             enabled=excluded.enabled,
             base_url=excluded.base_url,
             model=excluded.model,
             language=excluded.language,
             api_key_ciphertext=excluded.api_key_ciphertext,
             api_key_version=excluded.api_key_version,
             api_key_key_id=excluded.api_key_key_id,
             api_key_present=excluded.api_key_present,
             updated_at=now(),
             updated_by=excluded.updated_by''',
        values,
    )


def _apply_update(c, scope, existing, parsed) -> dict:
    wid = scope.principal.workspace_id
    user_id = scope.principal.user_id
    enabled = parsed['enabled']
    base_url = parsed['canonical_base_url']
    model = parsed['model']
    language = parsed['language']
    clear_api_key = parsed['clear_api_key']
    api_key = parsed['api_key']
    existing_key = bool(existing and existing['api_key_present'])

    if clear_api_key:
        if enabled:
            _fail(400, 'voice_api_key_required')
        _upsert_voice(
            c,
            (wid, False, '', '', 'auto', '', None, '', False, user_id),
        )
        return _settings_payload(False, '', '', 'auto', False, None, False, False)

    if api_key is not None:
        if not base_url:
            _fail(400, 'voice_base_url_invalid')
        if not model:
            _fail(400, 'voice_model_invalid')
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
        _upsert_voice(
            c,
            (
                wid, enabled, base_url, model, language,
                envelope.ciphertext, envelope.version, envelope.key_id, True,
                user_id,
            ),
        )
        return _settings_payload(
            enabled, base_url, model, language, True, envelope.version, True, False,
        )

    if existing_key:
        if not base_url:
            _fail(400, 'voice_base_url_invalid')
        try:
            existing_base_url, _host = _canonical_base_url(existing['base_url'], wid)
        except HTTPException:
            existing_base_url = ''
        if base_url != existing_base_url:
            _fail(400, 'voice_api_key_required')
        if not model:
            _fail(400, 'voice_model_invalid')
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
        _upsert_voice(
            c,
            (wid, enabled, base_url, model, language, ciphertext, version, key_id, True, user_id),
        )
        return _settings_payload(
            enabled, base_url, model, language, True, int(version), readable, False,
        )

    if enabled:
        if not base_url:
            _fail(400, 'voice_base_url_invalid')
        if not model:
            _fail(400, 'voice_model_invalid')
        _fail(400, 'voice_api_key_required')
    _upsert_voice(
        c,
        (wid, False, base_url, model, language, '', None, '', False, user_id),
    )
    return _settings_payload(False, base_url, model, language, False, None, False, False)


def _check_voice_transcription(c, scope, nid, expected_version, *, need_key: bool) -> dict:
    scope.authenticate(c)
    scope.can_create(c)
    try:
        normalized = scope.require(str(nid), 'write', c)
    except ValueError:
        _fail(404, 'Note not found or outside permitted scope')
    note = c.execute(
        'SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',
        (normalized,),
    ).fetchone()
    if not note or str(note['workspace_id']) != scope.principal.workspace_id:
        _fail(404, 'Note not found or outside permitted scope')
    if c.execute(
        'SELECT 1 FROM collaboration_documents WHERE note_id=%s',
        (normalized,),
    ).fetchone():
        _fail(409, 'collaboration_required')
    row = c.execute(
        f'SELECT {_SELECT_FIELDS} FROM voice_settings WHERE workspace_id=%s',
        (scope.principal.workspace_id,),
    ).fetchone()
    if row is None or not row['enabled']:
        _fail(409, 'voice_disabled')
    wid = scope.principal.workspace_id
    try:
        base_url, host = _canonical_base_url(row['base_url'], wid)
    except HTTPException:
        _fail(409, 'voice_unconfigured')
    if (
        not base_url
        or type(row['model']) is not str
        or not _MODEL_RE.fullmatch(row['model'])
        or row['language'] not in _LANGUAGES
        or not row['api_key_present']
    ):
        _fail(409, 'voice_unconfigured')
    version = _config_version(row)
    if (
        type(expected_version) is not str
        or not expected_version
        or type(version) is not str
        or not hmac.compare_digest(expected_version, version)
    ):
        _fail(409, 'voice_config_changed')
    plaintext = None
    try:
        envelope = _envelope_from_row(row)
        if envelope is None:
            _fail(409, 'voice_unconfigured')
        plaintext = decrypt_secret(envelope)
    except LocalCustodyError as exc:
        _custody_fail(exc)
    if need_key:
        key = plaintext
    else:
        scrub_bytearray(plaintext)
        key = None
    return {
        'base_url': base_url,
        'host': host,
        'model': row['model'],
        'language': row['language'],
        'config_version': version,
        'api_key': key,
    }


def _preflight_settings(row, workspace_id) -> dict:
    if row is None or not row['enabled']:
        return {
            'enabled': False,
            'ready': False,
            'config_version': _config_version(row),
        }
    version = _config_version(row)
    ready = False
    try:
        base_url, _host = _canonical_base_url(row['base_url'], workspace_id)
        if (
            base_url
            and type(row['model']) is str
            and _MODEL_RE.fullmatch(row['model'])
            and row['language'] in _LANGUAGES
            and row['api_key_present']
        ):
            envelope = _envelope_from_row(row)
            if envelope is not None:
                plaintext = decrypt_secret(envelope)
                scrub_bytearray(plaintext)
                ready = True
    except (HTTPException, LocalCustodyError):
        ready = False
    return {
        'enabled': True,
        'ready': ready,
        'config_version': version,
    }


def _validate_voice_destination(workspace_id, base_url: str):
    host = urlsplit(base_url).hostname or ''
    try:
        wid = str(uuid.UUID(str(workspace_id)))
        if wid != str(workspace_id).lower():
            raise ValueError
    except (ValueError, TypeError, AttributeError):
        _fail(409, 'voice_unconfigured')
    rule = EndpointRule(
        approval_id=wid,
        host=host,
        port=443,
        scheme='https',
        allowed_paths=frozenset({_TRANSCRIPTION_PATH}),
    )

    def resolver(hostname, port):
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        addresses = []
        for info in infos:
            addresses.append(info[4][0])
        return addresses

    try:
        allowlist = EndpointAllowlist([rule])
        return allowlist.validate_url(
            f'{base_url}/audio/transcriptions',
            approval_id=wid,
            resolver=resolver,
        )
    except (SecurityError, ValueError, TypeError):
        _fail(503, 'voice_endpoint_blocked')


def _admit_transcription() -> bool:
    global _ACTIVE_TRANSCRIPTIONS
    with _ADMISSION_LOCK:
        if _ACTIVE_TRANSCRIPTIONS >= MAX_CONCURRENT_TRANSCRIPTIONS:
            return False
        _ACTIVE_TRANSCRIPTIONS += 1
        return True


def _release_transcription() -> None:
    global _ACTIVE_TRANSCRIPTIONS
    with _ADMISSION_LOCK:
        if _ACTIVE_TRANSCRIPTIONS > 0:
            _ACTIVE_TRANSCRIPTIONS -= 1


def _magic_matches(mime: str, audio: bytearray) -> bool:
    if mime == 'audio/webm':
        return len(audio) >= 4 and audio[:4] == b'\x1a\x45\xdf\xa3'
    if mime == 'audio/ogg':
        return len(audio) >= 4 and audio[:4] == b'OggS'
    if mime == 'audio/mp4':
        return len(audio) >= 8 and audio[4:8] == b'ftyp'
    if mime == 'audio/wav':
        return (
            len(audio) >= 12
            and audio[:4] == b'RIFF'
            and audio[8:12] == b'WAVE'
        )
    return False


class _SocketHolder:
    """Tracks transport sockets so cancellation can close them immediately."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sockets = []
        self._closed = False

    def add(self, sock) -> None:
        with self._lock:
            self._sockets.append(sock)
            closed = self._closed
        if closed:
            self._close_one(sock)

    @staticmethod
    def _close_one(sock) -> None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            sock.close()
        except Exception:
            pass

    def close(self) -> None:
        with self._lock:
            sockets = self._sockets[:]
            self._sockets.clear()
            self._closed = True
        for sock in sockets:
            self._close_one(sock)


def _random_boundary(audio: bytearray) -> str:
    while True:
        boundary = secrets.token_hex(16)
        candidate = boundary.encode('ascii')
        if candidate not in audio:
            return boundary


def _build_multipart(
    audio: bytearray,
    mime: str,
    extension: str,
    model: str,
    language: str,
    boundary: str,
) -> bytearray:
    buffer = bytearray()
    buffer.extend(f'--{boundary}\r\n'.encode('ascii'))
    buffer.extend(
        f'Content-Disposition: form-data; name="file"; '
        f'filename="dictation.{extension}"\r\n'.encode('ascii')
    )
    buffer.extend(f'Content-Type: {mime}\r\n\r\n'.encode('ascii'))
    buffer.extend(audio)
    buffer.extend(f'\r\n--{boundary}\r\n'.encode('ascii'))
    buffer.extend(b'Content-Disposition: form-data; name="model"\r\n\r\n')
    buffer.extend(model.encode('ascii'))
    buffer.extend(f'\r\n--{boundary}\r\n'.encode('ascii'))
    buffer.extend(b'Content-Disposition: form-data; name="response_format"\r\n\r\n')
    buffer.extend(b'json\r\n')
    if language != 'auto':
        buffer.extend(f'--{boundary}\r\n'.encode('ascii'))
        buffer.extend(b'Content-Disposition: form-data; name="language"\r\n\r\n')
        buffer.extend(language.encode('ascii'))
        buffer.extend(b'\r\n')
    buffer.extend(f'--{boundary}--\r\n'.encode('ascii'))
    return buffer


def _remaining(deadline: float) -> float:
    return deadline - time.monotonic()


def _provider_transcription(
    *,
    validated,
    base_url: str,
    host: str,
    model: str,
    language: str,
    api_key: bytearray,
    mime: str,
    extension: str,
    audio: bytearray,
    holder: _SocketHolder,
    deadline: float | None = None,
) -> str:
    multipart = None
    response_body = None
    conn = None
    raw_socket = None
    tls_socket = None
    try:
        if deadline is None:
            deadline = time.monotonic() + _PROVIDER_OVERALL_TIMEOUT_SECONDS
        try:
            key_text = bytes(api_key).decode('ascii')
        except UnicodeDecodeError:
            _fail(503, 'llm_credential_unreadable')
        boundary = _random_boundary(audio)
        multipart = _build_multipart(audio, mime, extension, model, language, boundary)
        pinned_ip = validated.resolved_ips[0]
        try:
            address = ipaddress.ip_address(pinned_ip)
        except ValueError:
            _fail(503, 'voice_endpoint_blocked')
        family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
        try:
            raw_socket = socket.socket(family, socket.SOCK_STREAM)
        except OSError:
            _fail(502, 'voice_provider_failed')
        holder.add(raw_socket)
        remaining = _remaining(deadline)
        if remaining <= 0:
            _fail(504, 'voice_timeout')
        try:
            raw_socket.settimeout(min(_CONNECT_TIMEOUT_SECONDS, remaining))
            raw_socket.connect((pinned_ip, 443))
        except TimeoutError:
            _fail(504, 'voice_timeout')
        except OSError:
            _fail(502, 'voice_provider_failed')
        if _remaining(deadline) <= 0:
            _fail(504, 'voice_timeout')
        try:
            peer = raw_socket.getpeername()
            peer_ip = peer[0]
            verified_peer = validated.verify_peer_ip(peer_ip)
        except HTTPException:
            raise
        except (SecurityError, OSError, TypeError, IndexError):
            _fail(503, 'voice_endpoint_blocked')
        if verified_peer != pinned_ip:
            _fail(503, 'voice_endpoint_blocked')
        try:
            context = ssl.create_default_context()
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            remaining = _remaining(deadline)
            if remaining <= 0:
                _fail(504, 'voice_timeout')
            raw_socket.settimeout(min(_CONNECT_TIMEOUT_SECONDS, remaining))
            tls_socket = context.wrap_socket(raw_socket, server_hostname=host)
        except HTTPException:
            raise
        except TimeoutError:
            _fail(504, 'voice_timeout')
        except (ssl.SSLError, OSError, ValueError):
            _fail(502, 'voice_provider_failed')
        holder.add(tls_socket)
        if _remaining(deadline) <= 0:
            _fail(504, 'voice_timeout')

        conn = http.client.HTTPSConnection(
            host,
            443,
            context=context,
            timeout=_READ_TIMEOUT_SECONDS,
        )
        conn.sock = tls_socket
        conn.auto_open = 0
        conn.putrequest(
            'POST',
            validated.path,
            skip_host=True,
            skip_accept_encoding=True,
        )
        conn.putheader('Host', host)
        conn.putheader(
            'Content-Type',
            f'multipart/form-data; boundary={boundary}',
        )
        conn.putheader('Content-Length', str(len(multipart)))
        conn.putheader('Authorization', f'Bearer {key_text}')
        conn.putheader('Accept', 'application/json')
        conn.putheader('Accept-Encoding', 'identity')
        conn.putheader('Connection', 'close')
        remaining = _remaining(deadline)
        if remaining <= 0:
            _fail(504, 'voice_timeout')
        tls_socket.settimeout(min(_READ_TIMEOUT_SECONDS, remaining))
        conn.endheaders()
        view = memoryview(multipart)
        try:
            offset = 0
            while offset < len(view):
                remaining = _remaining(deadline)
                if remaining <= 0:
                    _fail(504, 'voice_timeout')
                tls_socket.settimeout(min(_READ_TIMEOUT_SECONDS, remaining))
                chunk = view[offset:offset + 65536]
                try:
                    conn.send(chunk)
                    offset += len(chunk)
                finally:
                    chunk.release()
        finally:
            view.release()
        remaining = _remaining(deadline)
        if remaining <= 0:
            _fail(504, 'voice_timeout')
        tls_socket.settimeout(min(_READ_TIMEOUT_SECONDS, remaining))
        response = conn.getresponse()
        status = response.status
        headers = {key.lower(): value for key, value in response.getheaders()}
        try:
            reject_redirect(status, headers)
        except SecurityError:
            _fail(502, 'voice_provider_failed')
        if status != 200:
            _fail(502, 'voice_provider_failed')
        encoding = headers.get('content-encoding')
        if encoding is not None and encoding.strip().lower() not in ('', 'identity'):
            _fail(502, 'voice_response_invalid')
        content_type = headers.get('content-type')
        if content_type is not None:
            base_type = content_type.split(';', 1)[0].strip().lower()
            if base_type and base_type != 'application/json':
                _fail(502, 'voice_response_invalid')
        response_body = bytearray()
        while True:
            remaining = _remaining(deadline)
            if remaining <= 0:
                _fail(504, 'voice_timeout')
            tls_socket.settimeout(min(_READ_TIMEOUT_SECONDS, remaining))
            amount = min(8192, _MAX_PROVIDER_RESPONSE_BYTES + 1 - len(response_body))
            if amount <= 0:
                _fail(502, 'voice_response_invalid')
            try:
                chunk = response.read(amount)
            except http.client.IncompleteRead:
                _fail(502, 'voice_response_invalid')
            if not chunk:
                break
            if len(response_body) + len(chunk) > _MAX_PROVIDER_RESPONSE_BYTES:
                _fail(502, 'voice_response_invalid')
            response_body.extend(chunk)
        if not response_body:
            _fail(502, 'voice_response_invalid')
        try:
            decoded = response_body.decode('utf-8')
            payload = json.loads(decoded)
        except (UnicodeDecodeError, ValueError, TypeError):
            _fail(502, 'voice_response_invalid')
        if type(payload) is not dict or 'text' not in payload:
            _fail(502, 'voice_response_invalid')
        text = payload.get('text')
        if type(text) is not str:
            _fail(502, 'voice_response_invalid')
        text = text.strip()
        try:
            text_bytes = text.encode('utf-8')
        except UnicodeEncodeError:
            _fail(502, 'voice_response_invalid')
        if not text or len(text_bytes) > _MAX_TRANSCRIPT_BYTES or '\x00' in text:
            _fail(502, 'voice_response_invalid')
        if key_text and key_text in text:
            _fail(502, 'voice_response_invalid')
        if (
            validated.url in text
            or base_url in text
            or host in text
        ):
            _fail(502, 'voice_response_invalid')
        return text
    except HTTPException:
        raise
    except TimeoutError:
        _fail(504, 'voice_timeout')
    except (ssl.SSLError, OSError, http.client.HTTPException, ValueError, TypeError):
        _fail(502, 'voice_provider_failed')
    finally:
        if multipart is not None:
            scrub_bytearray(multipart)
        if response_body is not None:
            scrub_bytearray(response_body)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        holder.close()


def register_voice_api(app, current, write_guard):
    @app.get('/api/settings/voice')
    def get_voice_settings(row=Depends(current)):
        scope = row['scope']
        with db() as c:
            scope.authenticate(c)
            scope.admin(c)
            settings = c.execute(
                f'SELECT {_SELECT_FIELDS} FROM voice_settings WHERE workspace_id=%s',
                (scope.principal.workspace_id,),
            ).fetchone()
            return _public_settings(settings, scope.principal.workspace_id)

    @app.put('/api/settings/voice')
    async def update_voice_settings(request: Request, row=Depends(write_guard)):
        scope = row['scope']

        def owner_precheck():
            with db() as c:
                scope.authenticate(c)
                scope.admin(c)

        await asyncio.to_thread(owner_precheck)
        body = await _read_json_object(request)
        parsed = _validate_update_payload(body, scope.principal.workspace_id)

        def save_settings():
            with mutation(scope) as c:
                wid = scope.principal.workspace_id
                existing = c.execute(
                    f'SELECT {_SELECT_FIELDS} FROM voice_settings '
                    'WHERE workspace_id=%s FOR UPDATE',
                    (wid,),
                ).fetchone()
                return _apply_update(c, scope, existing, parsed)

        return await asyncio.to_thread(save_settings)

    @app.get('/api/notes/{nid}/transcribe')
    def transcribe_preflight(nid: str, row=Depends(current)):
        scope = row['scope']
        with db() as c:
            scope.authenticate(c)
            scope.can_create(c)
            try:
                normalized = scope.require(str(nid), 'write', c)
            except ValueError:
                _fail(404, 'Note not found or outside permitted scope')
            note = c.execute(
                'SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',
                (normalized,),
            ).fetchone()
            if not note or str(note['workspace_id']) != scope.principal.workspace_id:
                _fail(404, 'Note not found or outside permitted scope')
            if c.execute(
                'SELECT 1 FROM collaboration_documents WHERE note_id=%s',
                (normalized,),
            ).fetchone():
                _fail(409, 'collaboration_required')
            settings = c.execute(
                f'SELECT {_SELECT_FIELDS} FROM voice_settings WHERE workspace_id=%s',
                (scope.principal.workspace_id,),
            ).fetchone()
            return _preflight_settings(settings, scope.principal.workspace_id)

    @app.post('/api/notes/{nid}/transcribe')
    async def transcribe_note(
        nid: str,
        request: Request,
        row=Depends(write_guard),
    ):
        scope = row['scope']
        if request.headers.get('x-voice-consent') != '1':
            _fail(403, 'voice_consent_required')
        if not _admit_transcription():
            _fail(429, 'voice_busy')
        audio = bytearray()
        api_key = None
        resources_released = False
        slot_handed_off = False

        def release_resources():
            nonlocal resources_released
            if resources_released:
                return
            resources_released = True
            if api_key is not None:
                scrub_bytearray(api_key)
            scrub_bytearray(audio)
            _release_transcription()

        def defer_worker_cleanup(task):
            nonlocal slot_handed_off
            if task.done() or slot_handed_off:
                return
            slot_handed_off = True
            _DEFERRED_PROVIDER_TASKS.add(task)

            def finish(done_task):
                _DEFERRED_PROVIDER_TASKS.discard(done_task)
                release_resources()

            task.add_done_callback(finish)

        try:
            config_header = request.headers.get('x-voice-config')

            def admission_check():
                with db() as c:
                    return _check_voice_transcription(
                        c, scope, nid, config_header, need_key=False,
                    )

            admission = await asyncio.to_thread(admission_check)

            duration_header = request.headers.get('x-voice-duration-ms')
            if duration_header is not None:
                if not duration_header.isdigit():
                    _fail(400, 'voice_audio_invalid')
                duration_ms = int(duration_header)
                if not 1 <= duration_ms <= 120000:
                    _fail(400, 'voice_audio_invalid')
            if request.headers.get('content-encoding') is not None:
                _fail(400, 'voice_audio_invalid')
            raw_content_type = request.headers.get('content-type')
            if not raw_content_type:
                _fail(415, 'voice_format_invalid')
            mime = raw_content_type.split(';', 1)[0].strip().lower()
            if mime not in _AUDIO_TYPES:
                _fail(415, 'voice_format_invalid')
            extension = _AUDIO_TYPES[mime]
            content_length = request.headers.get('content-length')
            if content_length is not None:
                if not content_length.isdigit():
                    _fail(400, 'voice_audio_invalid')
                declared = int(content_length)
                if declared > _MAX_AUDIO_BYTES:
                    _fail(413, 'voice_too_large')
                if declared == 0:
                    _fail(400, 'voice_audio_invalid')

            try:
                async with asyncio.timeout(_UPLOAD_TIMEOUT_SECONDS):
                    async for chunk in request.stream():
                        if not chunk:
                            continue
                        if len(audio) + len(chunk) > _MAX_AUDIO_BYTES:
                            _fail(413, 'voice_too_large')
                        audio.extend(chunk)
            except TimeoutError:
                _fail(504, 'voice_timeout')
            if not audio:
                _fail(400, 'voice_audio_invalid')
            if not _magic_matches(mime, audio):
                _fail(415, 'voice_format_invalid')

            validated = await asyncio.to_thread(
                _validate_voice_destination,
                scope.principal.workspace_id,
                admission['base_url'],
            )

            def send_time_check():
                with db() as c:
                    return _check_voice_transcription(
                        c, scope, nid, admission['config_version'], need_key=True,
                    )

            current_config = await asyncio.to_thread(send_time_check)
            api_key = current_config.get('api_key')
            if (
                current_config['base_url'] != admission['base_url']
                or current_config['host'] != admission['host']
                or current_config['model'] != admission['model']
                or current_config['language'] != admission['language']
                or validated.host != current_config['host']
            ):
                _fail(409, 'voice_config_changed')

            provider_deadline = (
                time.monotonic() + _PROVIDER_OVERALL_TIMEOUT_SECONDS
            )
            holder = _SocketHolder()
            task = asyncio.create_task(
                asyncio.to_thread(
                    _provider_transcription,
                    validated=validated,
                    base_url=current_config['base_url'],
                    host=current_config['host'],
                    model=current_config['model'],
                    language=current_config['language'],
                    api_key=api_key,
                    mime=mime,
                    extension=extension,
                    audio=audio,
                    holder=holder,
                    deadline=provider_deadline,
                )
            )

            def consume_task_result(done_task):
                if not done_task.cancelled():
                    done_task.exception()

            task.add_done_callback(consume_task_result)
            try:
                remaining = provider_deadline - time.monotonic()
                if remaining <= 0:
                    holder.close()
                    defer_worker_cleanup(task)
                    _fail(504, 'voice_timeout')
                try:
                    text = await asyncio.wait_for(
                        asyncio.shield(task),
                        timeout=remaining,
                    )
                except TimeoutError:
                    holder.close()
                    try:
                        await asyncio.wait_for(
                            asyncio.shield(task),
                            timeout=_PROVIDER_CLEANUP_GRACE_SECONDS,
                        )
                    except asyncio.CancelledError:
                        holder.close()
                        defer_worker_cleanup(task)
                        raise
                    except TimeoutError:
                        defer_worker_cleanup(task)
                    except BaseException:
                        pass
                    _fail(504, 'voice_timeout')
            except asyncio.CancelledError:
                holder.close()
                try:
                    await asyncio.wait_for(
                        asyncio.shield(task),
                        timeout=_PROVIDER_CLEANUP_GRACE_SECONDS,
                    )
                except asyncio.CancelledError:
                    holder.close()
                    defer_worker_cleanup(task)
                    raise
                except BaseException:
                    defer_worker_cleanup(task)
                raise
            except BaseException:
                holder.close()
                raise
            finally:
                if not task.done():
                    holder.close()

            def return_time_check():
                with db() as c:
                    return _check_voice_transcription(
                        c, scope, nid, admission['config_version'], need_key=False,
                    )

            await asyncio.to_thread(return_time_check)
            return {'text': text}
        finally:
            if not slot_handed_off:
                release_resources()
