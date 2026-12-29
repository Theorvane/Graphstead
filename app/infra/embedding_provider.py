"""External embedding provider policy, pinned-IP HTTPS dispatch, and response validation.

Default-OFF: external HTTP executes only when LIVE_EMBEDDING_HTTP_ENABLED is
literally ``"1"``. All policy rows are read by trusted workspace_id. Secrets are
decrypted only at dispatch through local_custody and mutable buffers are scrubbed.
This module never logs query text, keys, or raw provider errors.
"""
from __future__ import annotations

import ipaddress
import json
import math
import os
import re
import socket
import ssl
import struct
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from ..domain.knowledge import digest
from ..llm.embedding_config import (
    EXTERNAL_BACKEND,
    EXTERNAL_FINGERPRINT_PREFIX,
    MINILM_BACKEND,
    EmbeddingConfig,
    build_embedding_request,
    canonical_external_endpoint,
    embedding_generation_fingerprint,
)
from ..llm.local_custody import (
    EncryptedSecret,
    LocalCustodyError,
    decrypt_secret,
    scrub_bytearray,
)
from ..llm.security import (
    MAX_EMBEDDING_DIMENSION,
    ConnectorSlot,
    EndpointAllowlist,
    EndpointRule,
    EgressGate,
    EgressRequest,
    InstanceDestinationApproval,
    ProviderCapability,
    ProviderCapabilityProfile,
    ProviderDialect,
    SecurityError,
    SlotState,
    SourceEgressConsent,
    SourceRef,
    WorkspaceSlotConfig,
    raise_security_error,
    send_pinned_https_request,
    validate_embedding_vector,
    validate_provider_contract,
)

EMBEDDING_DIMENSION = 384
EMBEDDING_PURPOSE = 'embedding'
CONNECT_TIMEOUT = 3.0
READ_TIMEOUT = 5.0
TOTAL_TIMEOUT = 10.0
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
POLICY_LOCK = 1737001
QUOTA_LOCK_NAMESPACE = 1737002
_FLOAT32_MAX = 3.4028234663852886e38
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_ENDPOINT_PATH = '/v1/embeddings'
_POLICY_VERSION_RE = re.compile(r'^[a-z0-9_]{1,64}$')


def external_http_enabled() -> bool:
    """Literal "1" only; unset/malformed/other values are default-OFF."""
    return os.getenv('LIVE_EMBEDDING_HTTP_ENABLED') == '1'


def db():
    from .storage import db as storage_db
    return storage_db()


def _value(row: Any, key: str, default: Any = None) -> Any:
    if row is None:
        return default
    try:
        if isinstance(row, Mapping):
            return row.get(key, default)
        return row[key]
    except (KeyError, TypeError, IndexError):
        return default


def _utc_iso(value: Any) -> str:
    if hasattr(value, 'astimezone'):
        return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    if isinstance(value, str) and value:
        return value
    return '1970-01-01T00:00:00Z'


def _epoch(value: Any) -> float:
    if value is None:
        return 0.0
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.timestamp()
    if type(value) in (int, float) and math.isfinite(value):
        return float(value)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.timestamp()
        except ValueError:
            return 0.0
    return 0.0


def _json_value(row: Any, key: str, default: Any = None) -> Any:
    value = _value(row, key, default)
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str) and value:
        try:
            return json.loads(value)
        except (ValueError, TypeError):
            return default
    return value


def _envelope_from_row(row) -> EncryptedSecret | None:
    """Shared custody-envelope extraction from embedding_settings rows."""
    if row is None or not _value(row, 'api_key_present', False):
        return None
    ciphertext = _value(row, 'api_key_ciphertext')
    key_id = _value(row, 'api_key_key_id')
    version = _value(row, 'api_key_version')
    if not ciphertext or not key_id or version is None:
        raise LocalCustodyError('llm_credential_unreadable')
    return EncryptedSecret(
        key_id=key_id,
        version=int(version),
        ciphertext=ciphertext,
        updated_at=_utc_iso(_value(row, 'updated_at')),
    )


def _strict_dimension(row) -> int:
    dimension = _value(row, 'dimension')
    if type(dimension) is not int or dimension != EMBEDDING_DIMENSION:
        raise_security_error('dimension')
    return dimension


def _config_from_row(row, approval=None) -> EmbeddingConfig:
    """Map a settings row to a typed config; legacy external rows fail closed."""
    if row is None or _value(row, 'backend') == MINILM_BACKEND:
        return EmbeddingConfig()
    if _value(row, 'backend') != EXTERNAL_BACKEND:
        raise_security_error('configuration')
    dimension = _strict_dimension(row)
    approval_id = _value(row, 'approval_id')
    tokenizer_sha256 = _value(approval, 'tokenizer_sha256')
    if approval_id is None and approval is not None:
        approval_id = _value(approval, 'id')
    if tokenizer_sha256 is None:
        tokenizer_sha256 = _value(row, 'tokenizer_sha256')
    metadata_present = approval is not None or approval_id is not None or tokenizer_sha256 is not None
    return EmbeddingConfig(
        backend=EXTERNAL_BACKEND,
        provider=_value(row, 'provider'),
        base_url=_value(row, 'base_url'),
        model=_value(row, 'model'),
        encrypted_api_key=_envelope_from_row(row),
        dimension=dimension,
        external_enabled=bool(_value(row, 'external_enabled')),
        allow_loopback=bool(_value(row, 'allow_loopback')),
        approval_id=str(approval_id) if approval_id is not None else None,
        tokenizer_sha256=tokenizer_sha256 if metadata_present else None,
        dialect='embeddings-v1' if metadata_present else None,
    )


@dataclass(frozen=True)
class WorkspaceEmbeddingState:
    workspace_id: str
    external: bool
    config: EmbeddingConfig
    model_version: str | None = None
    approval_id: str | None = None
    approval_row: Mapping[str, Any] | None = field(default=None, repr=False)
    settings_row: Mapping[str, Any] | None = field(default=None, repr=False)
    config_version: int = 1
    policy_version: int | None = None
    tokenizer_sha256: str | None = None
    requests_per_minute: int = 0
    bytes_per_day: int = 0


def _approval_instance(row, *, now: float | None = None) -> InstanceDestinationApproval | None:
    if row is None:
        return None
    approval_id = str(_value(row, 'id'))
    return InstanceDestinationApproval(
        approval_id=approval_id,
        destination_url=_value(row, 'destination_url') or '',
        approved=bool(_value(row, 'approved')),
        revoked=_value(row, 'revoked_at') is not None,
        allowed_slots=frozenset({ConnectorSlot.OPTIONAL_EMBEDDING}),
        policy_version=int(_value(row, 'policy_version') or 0),
        expires_at=_epoch(_value(row, 'expires_at')),
    )


def _workspace_slot(state: WorkspaceEmbeddingState) -> WorkspaceSlotConfig:
    return WorkspaceSlotConfig(
        workspace_id=state.workspace_id,
        slot=ConnectorSlot.OPTIONAL_EMBEDDING,
        state=SlotState.ENABLED if state.config.external_enabled else SlotState.DISABLED,
        destination_approval_id=state.approval_id or '',
        model_name=state.config.model or '',
        revoked=False,
        config_version=state.config_version,
    )


def _consent_from_row(row) -> SourceEgressConsent:
    confirmation = _value(row, 'explicit_confirmation') or ''
    revoked = _value(row, 'revoked_at') is not None
    return SourceEgressConsent(
        workspace_id=str(_value(row, 'workspace_id')),
        source_id=str(_value(row, 'note_id')),
        source_revision=int(_value(row, 'revision') or 0),
        content_sha256=_value(row, 'content_sha256') or '',
        slot=ConnectorSlot.OPTIONAL_EMBEDDING,
        purpose=EMBEDDING_PURPOSE,
        destination_approval_id=str(_value(row, 'approval_id')),
        model_name=_value(row, 'model') or '',
        policy_version=int(_value(row, 'policy_version') or 0),
        consent_version=int(_value(row, 'consent_version') or 0),
        expires_at=_epoch(_value(row, 'expires_at')),
        granted=(confirmation == 'ALLOW_SOURCE_EGRESS' and not revoked),
        revoked=revoked,
        explicit_confirmation=confirmation,
    )


def load_workspace_state(c, workspace_id, *, lock: bool = False) -> WorkspaceEmbeddingState:
    """Read embedding_settings by trusted workspace_id only; strict 384 gate."""
    wid = str(UUID(str(workspace_id)))
    suffix = ' FOR SHARE' if lock else ''
    row = c.execute(
        'SELECT * FROM embedding_settings WHERE workspace_id=%s' + suffix,
        (wid,),
    ).fetchone()
    if row is None or _value(row, 'backend') == MINILM_BACKEND:
        return WorkspaceEmbeddingState(
            workspace_id=wid,
            external=False,
            config=EmbeddingConfig(),
            model_version=None,
            config_version=int(_value(row, 'config_version') or 1) if row is not None else 1,
        )
    if _value(row, 'backend') != EXTERNAL_BACKEND:
        raise_security_error('configuration')
    _strict_dimension(row)
    approval_id = _value(row, 'approval_id')
    approval_row = None
    if approval_id is not None:
        try:
            approval_uuid = str(UUID(str(approval_id)))
        except (ValueError, TypeError, AttributeError):
            raise_security_error('configuration')
        approval_row = c.execute(
            'SELECT * FROM embedding_approvals WHERE id=%s' + suffix,
            (approval_uuid,),
        ).fetchone()
    config = _config_from_row(row, approval_row)
    config.validate()
    if config.dimension != EMBEDDING_DIMENSION or type(config.dimension) is not int:
        raise_security_error('dimension')
    fingerprint = embedding_generation_fingerprint(config)
    tokenizer = _value(approval_row, 'tokenizer_sha256') if approval_row is not None else None
    policy_version = int(_value(approval_row, 'policy_version') or 0) if approval_row is not None else None
    return WorkspaceEmbeddingState(
        workspace_id=wid,
        external=True,
        config=config,
        model_version=fingerprint,
        approval_id=str(_value(row, 'approval_id')) if _value(row, 'approval_id') is not None else None,
        approval_row=approval_row,
        settings_row=row,
        config_version=int(_value(row, 'config_version') or 1),
        policy_version=policy_version,
        tokenizer_sha256=tokenizer,
        requests_per_minute=int(_value(approval_row, 'requests_per_minute') or 0),
        bytes_per_day=int(_value(approval_row, 'bytes_per_day') or 0),
    )


def is_external_generation_model(model_version: Any) -> bool:
    return (
        type(model_version) is str
        and (
            model_version.startswith(EXTERNAL_FINGERPRINT_PREFIX)
            or model_version.startswith('backend=external_api;')
        )
    )


def workspace_model_version(c, workspace_id) -> tuple[bool, str | None]:
    state = load_workspace_state(c, str(workspace_id))
    return state.external, state.model_version


def approval_for_binding(
    c,
    *,
    destination_url: str,
    provider: str,
    model: str,
    approval_id: str | None = None,
    now: float | None = None,
) -> Mapping[str, Any] | None:
    """Operator approval lookup only; never auto-creates approvals."""
    current = time.time() if now is None else now
    params: list[Any] = []
    sql = 'SELECT * FROM embedding_approvals WHERE destination_url=%s'
    params.append(destination_url)
    if approval_id is not None:
        try:
            parsed = str(UUID(str(approval_id)))
        except (ValueError, TypeError, AttributeError):
            return None
        sql += ' AND id=%s'
        params.append(parsed)
    sql += ' FOR SHARE'
    row = c.execute(sql, tuple(params)).fetchone()
    if row is None:
        return None
    if _value(row, 'provider') != provider or _value(row, 'model') != model:
        return None
    if not bool(_value(row, 'approved')):
        return None
    if _value(row, 'revoked_at') is not None:
        return None
    if _epoch(_value(row, 'expires_at')) <= current:
        return None
    tokenizer = _value(row, 'tokenizer_sha256')
    if type(tokenizer) is not str or not _SHA256_RE.fullmatch(tokenizer):
        return None
    return row


def canonical_destination_for_config(config: EmbeddingConfig) -> str:
    return canonical_external_endpoint(config)


def latest_consent(c, workspace_id, note_id, *, lock: bool = False):
    suffix = ' FOR SHARE' if lock else ''
    return c.execute(
        '''SELECT * FROM embedding_consents
           WHERE workspace_id=%s AND note_id=%s
           ORDER BY consent_version DESC LIMIT 1''' + suffix,
        (str(workspace_id), str(note_id)),
    ).fetchone()


def _latest_consents(c, workspace_id, note_ids: Sequence[str], *, lock: bool = False):
    if not note_ids:
        return {}
    if lock:
        rows = c.execute(
            '''SELECT * FROM embedding_consents
               WHERE workspace_id=%s AND note_id=ANY(%s::uuid[])
               ORDER BY note_id, consent_version DESC FOR SHARE''',
            (str(workspace_id), list(note_ids)),
        ).fetchall()
        latest = {}
        for row in rows:
            key = str(_value(row, 'note_id'))
            if key not in latest:
                latest[key] = row
        return latest
    rows = c.execute(
        '''SELECT DISTINCT ON (note_id) *
           FROM embedding_consents
           WHERE workspace_id=%s AND note_id=ANY(%s::uuid[])
           ORDER BY note_id, consent_version DESC''',
        (str(workspace_id), list(note_ids)),
    ).fetchall()
    return {str(_value(row, 'note_id')): row for row in rows}


def source_ref(note) -> SourceRef:
    content_sha256 = digest(note['body'])
    ref = SourceRef(
        source_id=str(note['id']),
        revision=int(note['rev']),
        content_sha256=content_sha256,
    )
    ref.validate()
    return ref


def _validate_sources(sources: Any) -> tuple[SourceRef, ...]:
    if isinstance(sources, (str, bytes, bytearray)):
        raise_security_error('configuration')
    try:
        items = tuple(sources)
    except TypeError:
        raise_security_error('configuration')
    if not items or len(items) > 32:
        raise_security_error('configuration')
    seen: set[str] = set()
    for item in items:
        if type(item) is not SourceRef:
            raise_security_error('configuration')
        item.validate()
        if item.source_id in seen:
            raise_security_error('configuration')
        seen.add(item.source_id)
    return items


def _validate_latest_consents(
    state: WorkspaceEmbeddingState,
    consent_rows: Mapping[str, Any],
    sources: Sequence[SourceRef],
    *,
    now: float,
) -> list[SourceEgressConsent]:
    result: list[SourceEgressConsent] = []
    for source in sources:
        row = consent_rows.get(source.source_id)
        if row is None:
            raise_security_error('consent')
        if str(_value(row, 'workspace_id')) != state.workspace_id:
            raise_security_error('consent')
        if str(_value(row, 'approval_id')) != str(state.approval_id):
            raise_security_error('consent')
        if _value(row, 'model') != state.config.model:
            raise_security_error('consent')
        if int(_value(row, 'policy_version') or 0) != int(state.policy_version or 0):
            raise_security_error('consent')
        if int(_value(row, 'config_version') or 0) != state.config_version:
            raise_security_error('consent')
        if _value(row, 'revoked_at') is not None or _value(row, 'explicit_confirmation') != 'ALLOW_SOURCE_EGRESS':
            raise_security_error('revoked')
        consent = _consent_from_row(row)
        if not consent.matches(
            workspace_id=state.workspace_id,
            source=source,
            slot=ConnectorSlot.OPTIONAL_EMBEDDING,
            purpose=EMBEDDING_PURPOSE,
            destination_approval_id=str(state.approval_id),
            model_name=state.config.model,
            policy_version=int(state.policy_version or 0),
            now=now,
        ):
            raise_security_error('consent')
        result.append(consent)
    return result


def _validate_approval_for_state(
    state: WorkspaceEmbeddingState,
    *,
    endpoint_url: str,
    now: float,
    require_enabled: bool = True,
) -> InstanceDestinationApproval:
    if not state.external:
        raise_security_error('slot_disabled')
    if require_enabled and not external_http_enabled():
        raise_security_error('slot_disabled')
    if state.config.allow_loopback:
        raise_security_error('ssrf')
    if state.approval_row is None or state.approval_id is None:
        raise_security_error('consent')
    if not state.tokenizer_sha256:
        raise_security_error('tokenizer')
    if _value(state.approval_row, 'provider') != state.config.provider:
        raise_security_error('configuration')
    if _value(state.approval_row, 'model') != state.config.model:
        raise_security_error('configuration')
    if _value(state.approval_row, 'destination_url') != endpoint_url:
        raise_security_error('allowlist')
    approval = _approval_instance(state.approval_row, now=now)
    if approval is None:
        raise_security_error('consent')
    if approval.revoked:
        raise_security_error('revoked')
    if not approval.is_active_for(
        slot=ConnectorSlot.OPTIONAL_EMBEDDING,
        destination_url=endpoint_url,
        now=now,
    ):
        raise_security_error('consent')
    return approval


def _endpoint_rule(destination_url: str, approval_id: str) -> EndpointRule:
    try:
        parts = urlsplit(destination_url)
        host = parts.hostname
        port = parts.port or 443
    except (ValueError, TypeError):
        raise_security_error('allowlist')
    if (parts.scheme != 'https' or not host or parts.username is not None
            or parts.password is not None or '@' in parts.netloc
            or parts.query or parts.fragment or parts.path != _ENDPOINT_PATH):
        raise_security_error('allowlist')
    if parts.netloc != host and parts.netloc != f'{host}:{port}':
        raise_security_error('allowlist')
    rule = EndpointRule(
        approval_id=approval_id,
        host=host,
        port=port,
        scheme='https',
        allowed_paths=frozenset({_ENDPOINT_PATH}),
        approved_private_ips=frozenset(),
        require_tls=True,
    )
    rule.validate()
    canonical = f'https://{parts.netloc}{_ENDPOINT_PATH}'
    if destination_url != canonical:
        raise_security_error('allowlist')
    return rule


def _default_resolver(host: str, port: int) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        raise_security_error('ssrf')
    ips: list[str] = []
    for info in infos:
        try:
            address = info[4][0]
        except (IndexError, TypeError):
            raise_security_error('ssrf')
        if address not in ips:
            ips.append(address)
    if not ips:
        raise_security_error('ssrf')
    return ips


class _SocketProxy:
    """Production socket wrapper: family-aware, deadline, pinned-peer verification."""

    def __init__(self, raw=None, deadline: float | None = None):
        self._raw = raw
        self._deadline = time.monotonic() + TOTAL_TIMEOUT if deadline is None else deadline
        self._nominal_timeout: float | None = None
        self._expected_ip: str | None = None

    def _remaining(self) -> float:
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('pinned request deadline exceeded')
        return remaining

    def _ensure_raw(self, address):
        if self._raw is None:
            try:
                ip = ipaddress.ip_address(str(address[0]))
                family = socket.AF_INET6 if ip.version == 6 else socket.AF_INET
            except ValueError:
                raise SecurityError('ssrf')
            try:
                self._raw = socket.socket(family, socket.SOCK_STREAM)
            except Exception:
                raise OSError('socket unavailable')
        return self._raw

    def settimeout(self, value):
        self._nominal_timeout = value
        if self._raw is None:
            return None
        if value is not None:
            value = min(float(value), self._remaining())
        return self._raw.settimeout(value)

    def connect(self, address):
        expected = str(address[0])
        raw = self._ensure_raw(address)
        remaining = self._remaining()
        nominal = self._nominal_timeout if self._nominal_timeout is not None else remaining
        raw.settimeout(min(float(nominal), remaining))
        raw.connect(address)
        self._expected_ip = expected
        try:
            peer = raw.getpeername()[0]
        except Exception:
            raise OSError('peer unavailable')
        try:
            normalized_peer = ipaddress.ip_address(str(peer)).compressed
            normalized_expected = ipaddress.ip_address(expected).compressed
        except ValueError:
            raise SecurityError('ssrf')
        if normalized_peer != normalized_expected:
            raise SecurityError('ssrf')

    def sendall(self, data):
        raw = self._raw
        if raw is None:
            raise OSError('not connected')
        raw.settimeout(min(float(self._nominal_timeout or self._remaining()),
                           self._remaining()))
        return raw.sendall(data)

    def recv(self, size):
        raw = self._raw
        if raw is None:
            raise OSError('not connected')
        raw.settimeout(min(float(self._nominal_timeout or self._remaining()),
                           self._remaining()))
        return raw.recv(size)

    def getpeername(self):
        if self._raw is None:
            raise OSError('not connected')
        return self._raw.getpeername()

    def close(self):
        if self._raw is not None:
            return self._raw.close()
        return None

    def __getattr__(self, name):
        raw = object.__getattribute__(self, '_raw')
        if raw is None:
            raise AttributeError(name)
        return getattr(raw, name)


class _BoundedTLSSocket:
    def __init__(self, tls_socket, deadline: float):
        self._tls = tls_socket
        self._deadline = deadline
        self._nominal_timeout: float | None = None

    def _remaining(self) -> float:
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('pinned request deadline exceeded')
        return remaining

    def settimeout(self, value):
        self._nominal_timeout = value
        if value is not None:
            self._tls.settimeout(min(float(value), self._remaining()))
        else:
            self._tls.settimeout(self._remaining())

    def sendall(self, data):
        self._tls.settimeout(min(float(self._nominal_timeout or self._remaining()),
                                 self._remaining()))
        return self._tls.sendall(data)

    def recv(self, size):
        self._tls.settimeout(min(float(self._nominal_timeout or self._remaining()),
                                 self._remaining()))
        return self._tls.recv(size)

    def close(self):
        return self._tls.close()

    def __getattr__(self, name):
        return getattr(self._tls, name)


class _PinnedTLSContext:
    """Pass-through SSLContext wrapper with pre-handshake peer verification."""

    def __init__(self, context):
        self._context = context
        self.check_hostname = context.check_hostname
        self.verify_mode = context.verify_mode
        self.minimum_version = context.minimum_version

    def wrap_socket(self, raw_socket, server_hostname=None):
        deadline = getattr(raw_socket, '_deadline', time.monotonic() + TOTAL_TIMEOUT)
        expected_ip = getattr(raw_socket, '_expected_ip', None)
        actual_raw = getattr(raw_socket, '_raw', raw_socket)
        if expected_ip is not None:
            try:
                peer = actual_raw.getpeername()[0]
                if ipaddress.ip_address(str(peer)).compressed != ipaddress.ip_address(expected_ip).compressed:
                    raise SecurityError('ssrf')
            except SecurityError:
                raise
            except Exception:
                raise SecurityError('ssrf')
        tls_socket = self._context.wrap_socket(actual_raw, server_hostname=server_hostname)
        return _BoundedTLSSocket(tls_socket, deadline)


def _default_socket_factory():
    try:
        return _SocketProxy(None, time.monotonic() + TOTAL_TIMEOUT)
    except Exception:
        raise_security_error('transport')


def _default_tls_context_factory():
    try:
        context = ssl.create_default_context()
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.check_hostname = True
        context.verify_mode = ssl.CERT_REQUIRED
    except Exception:
        raise_security_error('configuration')
    return _PinnedTLSContext(context)


def _json_object_no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate_json_key')
        result[key] = value
    return result


def _reject_json_constant(_value):
    raise ValueError('invalid_json_constant')


def validate_embedding_response(
    body: bytes,
    *,
    expected_model: str,
    expected_count: int,
    expected_dimension: int = EMBEDDING_DIMENSION,
) -> list[list[float]]:
    """Validate bounded JSON, matching model, unique indices and 384-d vectors."""
    if type(body) is not bytes or len(body) > MAX_RESPONSE_BYTES:
        raise_security_error('transport')
    if type(expected_count) is not int or expected_count < 1:
        raise_security_error('configuration')
    try:
        decoded = body.decode('utf-8')
        payload = json.loads(
            decoded,
            object_pairs_hook=_json_object_no_duplicates,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeError, ValueError, TypeError, json.JSONDecodeError):
        raise_security_error('transport')
    if type(payload) is not dict:
        raise_security_error('transport')
    if payload.get('model') != expected_model:
        raise_security_error('transport')
    data = payload.get('data')
    if type(data) is not list or len(data) != expected_count:
        raise_security_error('transport')
    indexed: dict[int, list[float]] = {}
    for item in data:
        if type(item) is not dict:
            raise_security_error('transport')
        index = item.get('index')
        if type(index) is not int or not 0 <= index < expected_count or index in indexed:
            raise_security_error('transport')
        raw_vector = item.get('embedding')
        try:
            vector = validate_embedding_vector(
                raw_vector, expected_dimension=expected_dimension,
            )
        except SecurityError as error:
            raise_security_error(error.code)
        values: list[float] = []
        squared = 0.0
        for value in vector:
            if type(value) not in (int, float) or not math.isfinite(value):
                raise_security_error('dimension')
            if abs(value) > _FLOAT32_MAX:
                raise_security_error('dimension')
            try:
                struct.pack('>f', float(value))
            except (OverflowError, struct.error, ValueError):
                raise_security_error('dimension')
            number = float(value)
            if not math.isfinite(number):
                raise_security_error('dimension')
            squared += number * number
            values.append(number)
        norm = math.sqrt(squared)
        if not math.isfinite(norm) or norm <= 0.0:
            raise_security_error('dimension')
        indexed[index] = values
    if set(indexed) != set(range(expected_count)):
        raise_security_error('transport')
    return [indexed[index] for index in range(expected_count)]


def _state_identity(state: WorkspaceEmbeddingState) -> tuple:
    return (
        state.workspace_id,
        state.external,
        state.approval_id,
        state.config_version,
        state.policy_version,
        state.tokenizer_sha256,
        state.model_version,
        state.config.backend,
        state.config.provider,
        state.config.base_url,
        state.config.model,
        state.config.dimension,
        state.config.allow_loopback,
        state.requests_per_minute,
        state.bytes_per_day,
    )


def _insert_event(
    c,
    *,
    event_id: str,
    workspace_id: str,
    approval_id: str | None,
    source_ids: Sequence[str],
    policy_version: int,
    consent_version: int | None,
    byte_count: int,
    outcome: str,
    reason: str,
) -> None:
    if not _POLICY_VERSION_RE.fullmatch(reason):
        reason = 'error'
    c.execute(
        '''INSERT INTO embedding_egress_events(
             id,workspace_id,approval_id,source_ids,policy_version,
             consent_version,bytes,outcome,reason
           ) VALUES(%s,%s,%s,%s::uuid[],%s,%s,%s,%s,%s)''',
        (
            event_id, workspace_id, approval_id,
            [str(item) for item in source_ids],
            int(policy_version), consent_version, int(byte_count),
            outcome, reason,
        ),
    )


def embed_workspace_texts(
    workspace_id: str,
    texts: Any,
    *,
    sources: Any,
    connection_factory: Callable[[], Any] | None = None,
    socket_factory: Callable[[], Any] | None = None,
    tls_context_factory: Callable[[], Any] | None = None,
    resolver: Callable[[str, int], Sequence[str]] | None = None,
    clock: Callable[[], float] | None = None,
    generation_id: str | None = None,
) -> list[list[float]]:
    """Authorize and execute one bounded external /v1/embeddings batch."""
    if not external_http_enabled():
        raise_security_error('slot_disabled')
    refs = _validate_sources(sources)
    cf = connection_factory or db
    now_fn = clock or time.time
    if generation_id is not None:
        try:
            str(UUID(str(generation_id)))
        except (ValueError, TypeError, AttributeError):
            raise_security_error('configuration')
    wid = str(UUID(str(workspace_id)))

    with cf() as c:
        c.execute("SET LOCAL statement_timeout='5s'")
        state = load_workspace_state(c, wid)
        if not state.external:
            raise_security_error('slot_disabled')
        if state.model_version is None:
            raise_security_error('configuration')
        request = build_embedding_request(
            state.config, texts=texts, approval_id=str(state.approval_id or ''),
        )
        if request.endpoint_rule is None:
            raise_security_error('ssrf')
        endpoint_url = request.endpoint_url
        if not state.tokenizer_sha256:
            raise_security_error('tokenizer')
        profile = ProviderCapabilityProfile(
            provider_id=state.config.provider,
            dialect=ProviderDialect.EMBEDDINGS_V1,
            model_name=state.config.model,
            tokenizer_fingerprint=state.tokenizer_sha256,
            capabilities=frozenset({ProviderCapability.EMBEDDING}),
            embedding_dimension=EMBEDDING_DIMENSION,
            assume_openai_parity=False,
            iamrouter_verified=False,
        )
        validate_provider_contract(
            slot=ConnectorSlot.OPTIONAL_EMBEDDING,
            profile=profile,
            expected_tokenizer=state.tokenizer_sha256,
            required_capabilities=frozenset({ProviderCapability.EMBEDDING}),
            expected_dimension=EMBEDDING_DIMENSION,
        )
        now = float(now_fn())
        approval = _validate_approval_for_state(state, endpoint_url=endpoint_url, now=now)
        consent_rows = _latest_consents(c, wid, [item.source_id for item in refs])
        preflight_consents = _validate_latest_consents(
            state, consent_rows, refs, now=now,
        )

    rule = _endpoint_rule(endpoint_url, str(state.approval_id))
    endpoint_request = EgressRequest(
        workspace_id=wid,
        slot=ConnectorSlot.OPTIONAL_EMBEDDING,
        purpose=EMBEDDING_PURPOSE,
        destination_approval_id=str(state.approval_id),
        destination_url=endpoint_url,
        model_name=state.config.model,
        sources=refs,
    )
    body = json.dumps(
        request.payload, ensure_ascii=True, separators=(',', ':'),
    ).encode('utf-8')
    reserved_bytes = len(body)
    snapshot_identity = _state_identity(state)
    reservation: dict[str, Any] = {'event_id': None}
    consent_versions = [item.consent_version for item in preflight_consents]
    min_consent_version = min(consent_versions) if consent_versions else None
    source_ids = [item.source_id for item in refs]

    def live_authorizer(gate_request: EgressRequest, validated) -> bool:
        if not external_http_enabled():
            raise_security_error('slot_disabled')
        decision_code: str | None = None
        event_id = str(uuid4())
        with cf() as c:
            c.execute("SET LOCAL lock_timeout='3000ms'")
            c.execute("SET LOCAL statement_timeout='5000ms'")
            c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
            c.execute(
                'SELECT pg_advisory_xact_lock(%s, hashtext(%s))',
                (QUOTA_LOCK_NAMESPACE, f'{wid}:{state.approval_id}'),
            )
            current_now = float(now_fn())
            try:
                current_state = load_workspace_state(c, wid, lock=True)
                if _state_identity(current_state) != snapshot_identity:
                    decision_code = 'consent'
                else:
                    approval = _validate_approval_for_state(
                        current_state, endpoint_url=endpoint_url, now=current_now,
                    )
                    current_rows = _latest_consents(
                        c, wid, [item.source_id for item in refs], lock=True,
                    )
                    current_consents = _validate_latest_consents(
                        current_state, current_rows, refs, now=current_now,
                    )
                    current_min_consent = min(item.consent_version for item in current_consents)
                    quota = c.execute(
                        '''SELECT
                             count(*) FILTER (
                               WHERE at > clock_timestamp() - interval '1 minute'
                             ) AS minute_count,
                             coalesce(sum(bytes) FILTER (
                               WHERE at > clock_timestamp() - interval '1 day'
                             ), 0) AS day_bytes
                           FROM embedding_egress_events
                           WHERE workspace_id=%s AND approval_id=%s
                             AND outcome IN ('reserved','allow','error')''',
                        (wid, str(current_state.approval_id)),
                    ).fetchone()
                    minute_count = int(_value(quota, 'minute_count', 0) or 0)
                    day_bytes = int(_value(quota, 'day_bytes', 0) or 0)
                    if (minute_count + 1 > current_state.requests_per_minute
                            or day_bytes + reserved_bytes > current_state.bytes_per_day):
                        decision_code = 'consent'
                    else:
                        _insert_event(
                            c,
                            event_id=event_id,
                            workspace_id=wid,
                            approval_id=str(current_state.approval_id),
                            source_ids=source_ids,
                            policy_version=int(current_state.policy_version or 0),
                            consent_version=current_min_consent,
                            byte_count=reserved_bytes,
                            outcome='reserved',
                            reason='ok',
                        )
                        reservation['event_id'] = event_id
            except SecurityError as error:
                decision_code = error.code
            if decision_code is not None:
                _insert_event(
                    c,
                    event_id=str(uuid4()),
                    workspace_id=wid,
                    approval_id=str(state.approval_id) if state.approval_id else None,
                    source_ids=source_ids,
                    policy_version=int(state.policy_version or 0),
                    consent_version=min_consent_version,
                    byte_count=0,
                    outcome='deny',
                    reason=decision_code,
                )
        if decision_code is not None:
            raise_security_error(decision_code)
        return True

    allowlist = EndpointAllowlist([rule])
    gate = EgressGate(
        allowlist=allowlist,
        resolver=resolver or _default_resolver,
        live_authorizer=live_authorizer,
        clock=now_fn,
    )

    key_buffer: bytearray | None = None
    auth_buffer: bytearray | None = None
    outcome = 'error'
    reason = 'transport'
    try:
        try:
            key_buffer = decrypt_secret(state.config.encrypted_api_key)
        except LocalCustodyError:
            outcome = 'error'
            reason = 'custody'
            raise_security_error('custody')
        auth_buffer = bytearray(b'Bearer ')
        auth_buffer.extend(key_buffer)
        scrub_bytearray(key_buffer)
        headers = {
            'Authorization': auth_buffer,
            'Content-Type': 'application/json',
        }
        response = send_pinned_https_request(
            gate=gate,
            request=endpoint_request,
            instance_approval=approval,
            workspace_slot=_workspace_slot(state),
            source_consents=preflight_consents,
            method='POST',
            headers=headers,
            body=body,
            connect_timeout=CONNECT_TIMEOUT,
            read_timeout=READ_TIMEOUT,
            max_response_bytes=MAX_RESPONSE_BYTES,
            socket_factory=socket_factory or _default_socket_factory,
            tls_context_factory=tls_context_factory or _default_tls_context_factory,
        )
        if response.status_code != 200:
            outcome = 'error'
            reason = 'transport'
            raise_security_error('transport')
        vectors = validate_embedding_response(
            response.body,
            expected_model=state.config.model,
            expected_count=len(request.payload['input']),
            expected_dimension=EMBEDDING_DIMENSION,
        )
        outcome = 'allow'
        reason = 'ok'
        reservation['result'] = vectors
    except SecurityError as error:
        outcome = 'error'
        reason = error.code
        raise_security_error(error.code)
    except Exception:
        outcome = 'error'
        reason = 'transport'
        raise_security_error('transport')
    finally:
        if key_buffer is not None:
            scrub_bytearray(key_buffer)
        if auth_buffer is not None:
            scrub_bytearray(auth_buffer)
        event_id = reservation.get('event_id')
        if event_id:
            try:
                safe_reason = reason if _POLICY_VERSION_RE.fullmatch(str(reason)) else 'error'
                with cf() as c:
                    c.execute(
                        '''UPDATE embedding_egress_events
                           SET outcome=%s, reason=%s WHERE id=%s''',
                        (outcome, safe_reason, event_id),
                    )
            except Exception:
                pass
    return reservation['result']


# Conservative aliases for callers/tests naming the provider dispatch explicitly.
embed_external = embed_workspace_texts
embed_many_external = embed_workspace_texts


def validate_generation_policy(c, generation) -> bool:
    """Live external policy/fingerprint check for every staged source at publish."""
    wid = str(_value(generation, 'workspace_id'))
    model_version = _value(generation, 'model_version')
    if not is_external_generation_model(model_version):
        return True
    try:
        state = load_workspace_state(c, wid)
        if not state.external or state.model_version != model_version:
            return False
        if state.approval_row is None or state.approval_id is None:
            return False
        endpoint_url = canonical_external_endpoint(state.config)
        approval = _validate_approval_for_state(
            state, endpoint_url=endpoint_url, now=time.time(), require_enabled=False,
        )
        if approval is None:
            return False
        rows = c.execute(
            '''SELECT note_id,revision,content_sha256,deleted
               FROM index_generation_sources WHERE generation_id=%s''',
            (str(_value(generation, 'id')),),
        ).fetchall()
        sources: list[SourceRef] = []
        for row in rows:
            if bool(_value(row, 'deleted')):
                continue
            ref = SourceRef(
                source_id=str(_value(row, 'note_id')),
                revision=int(_value(row, 'revision')),
                content_sha256=_value(row, 'content_sha256'),
            )
            ref.validate()
            sources.append(ref)
        consent_rows = _latest_consents(
            c, wid, [item.source_id for item in sources],
        )
        _validate_latest_consents(
            state, consent_rows, sources, now=time.time(),
        )
        return True
    except SecurityError:
        return False


def recheck_authorized(
    c,
    state: WorkspaceEmbeddingState,
    sources: Sequence[SourceRef],
    *,
    now: float | None = None,
) -> None:
    """Revalidate live policy rows in the caller's locked transaction."""
    if not external_http_enabled():
        raise_security_error('slot_disabled')
    current_now = time.time() if now is None else now
    refs = _validate_sources(sources)
    current = load_workspace_state(c, state.workspace_id, lock=True)
    if _state_identity(current) != _state_identity(state):
        raise_security_error('consent')
    endpoint_url = canonical_external_endpoint(current.config)
    _validate_approval_for_state(current, endpoint_url=endpoint_url, now=current_now)
    rows = _latest_consents(
        c, current.workspace_id, [item.source_id for item in refs], lock=True,
    )
    _validate_latest_consents(current, rows, refs, now=current_now)
