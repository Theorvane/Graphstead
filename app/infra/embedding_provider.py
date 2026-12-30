"""External embedding provider policy, pinned-IP HTTPS dispatch, and response validation.

Default-OFF: external HTTP executes only when LIVE_EMBEDDING_HTTP_ENABLED is
literally ``"1"``. All policy rows are read by trusted workspace_id. Secrets are
decrypted only at dispatch through local_custody and mutable key/Authorization
buffers remain owned by the dispatch worker until it exits. A single monotonic
deadline covers preflight, DNS resolution, final locked authorization, connect
and response reads; cancellation closes tracked sockets and defers slot/buffer
cleanup to the worker when it is still alive. This module never logs query text,
keys, or raw provider errors.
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
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from ..domain.knowledge import MAX_ATTEMPTS, digest
from ..domain.titles import normalize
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
CLEANUP_GRACE_SECONDS = 1.0
MAX_CONCURRENT_DISPATCHES = 4
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
POLICY_LOCK = 1737001
QUOTA_LOCK_NAMESPACE = 1737002
_FLOAT32_MAX = 3.4028234663852886e38
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_ENDPOINT_PATH = '/v1/embeddings'
_POLICY_VERSION_RE = re.compile(r'^[a-z0-9_]{1,64}$')
_ADMISSION_LOCK = threading.Lock()
_ACTIVE_DISPATCHES: set[threading.Thread] = set()


def external_http_enabled() -> bool:
    """Literal "1" only; unset/malformed/other values are default-OFF."""
    return os.getenv('LIVE_EMBEDDING_HTTP_ENABLED') == '1'


def db():
    from .storage import db as storage_db
    return storage_db(connect_timeout=math.ceil(TOTAL_TIMEOUT))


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


def timestamp_epoch(value: Any) -> float:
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


def envelope_from_settings_row(row) -> EncryptedSecret | None:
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


def config_from_settings_row(row, approval=None) -> EmbeddingConfig:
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
        encrypted_api_key=envelope_from_settings_row(row),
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
        expires_at=timestamp_epoch(_value(row, 'expires_at')),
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
        expires_at=timestamp_epoch(_value(row, 'expires_at')),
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
    config = config_from_settings_row(row, approval_row)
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
    if timestamp_epoch(_value(row, 'expires_at')) <= current:
        return None
    tokenizer = _value(row, 'tokenizer_sha256')
    if type(tokenizer) is not str or not _SHA256_RE.fullmatch(tokenizer):
        return None
    return row


def latest_consent(c, workspace_id, note_id, *, lock: bool = False):
    return _latest_consents(c, workspace_id, [str(note_id)], lock=lock).get(str(note_id))


def _latest_consents(c, workspace_id, note_ids: Sequence[str], *, lock: bool = False):
    if not note_ids:
        return {}
    # Check authority on the latest record. Filtering out former owners in
    # WHERE could incorrectly revive an older grant after a revocation.
    suffix = ' FOR SHARE' if lock else ''
    rows = c.execute(
        f"""SELECT ec.*, EXISTS (
              SELECT 1 FROM workspace_members m JOIN app_users u ON u.id=m.user_id
              WHERE m.workspace_id=ec.workspace_id AND m.user_id=ec.granted_by
                AND m.role='owner' AND NOT u.disabled
            ) AS grantor_authorized
            FROM unnest(%s::uuid[]) AS requested(id)
            CROSS JOIN LATERAL (
              SELECT * FROM embedding_consents
              WHERE workspace_id=%s AND note_id=requested.id
              ORDER BY consent_version DESC LIMIT 1{suffix}
            ) ec""",
        (list(note_ids), str(workspace_id)),
    ).fetchall()
    return {str(row['note_id']): row for row in rows}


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
        if not _value(row, 'grantor_authorized'):
            raise_security_error('revoked')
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


def validate_approval_for_state(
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


class _SocketHolder:
    """Tracks active transport sockets so deadline/cancellation closes them promptly."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sockets = []
        self._closed = False
        self._had_sockets = False

    @property
    def had_sockets(self) -> bool:
        with self._lock:
            return self._had_sockets

    def add(self, sock) -> None:
        with self._lock:
            self._sockets.append(sock)
            self._had_sockets = True
            closed = self._closed
        if closed:
            self._close_one(sock)
            raise_security_error('transport')

    @staticmethod
    def _close_one(sock) -> None:
        try:
            shutdown = getattr(sock, 'shutdown', None)
            if callable(shutdown):
                shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            close = getattr(sock, 'close', None)
            if callable(close):
                close()
        except Exception:
            pass

    def close(self) -> None:
        with self._lock:
            sockets = self._sockets[:]
            self._sockets.clear()
            self._closed = True
        for sock in sockets:
            self._close_one(sock)


class _DeadlineSocket:
    """One deadline for TCP connect, TLS handshake and all encrypted I/O."""

    def __init__(self, raw, deadline: float):
        self.raw = raw
        self._deadline = deadline
        self._timeout = None
        self._closed = threading.Event()

    def check_open(self):
        if self._closed.is_set():
            raise_security_error('transport')

    def clamp_timeout(self):
        self.check_open()
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('pinned request deadline exceeded')
        self.raw.settimeout(remaining if self._timeout is None else min(self._timeout, remaining))

    def settimeout(self, value):
        self._timeout = value
        if self.raw is not None:
            self.clamp_timeout()

    def connect(self, address):
        expected = ipaddress.ip_address(address[0])
        self.check_open()
        if self.raw is None:
            self.raw = _default_socket_factory(expected.version)
            # Cancellation may have closed the wrapper during allocation.
            if self._closed.is_set():
                self.raw.close()
                raise_security_error('transport')
        self.clamp_timeout()
        self.check_open()
        self.raw.connect(address)
        if ipaddress.ip_address(self.raw.getpeername()[0]) != expected:
            raise_security_error('ssrf')

    def sendall(self, data):
        self.clamp_timeout()
        return self.raw.sendall(data)

    def recv(self, size):
        self.clamp_timeout()
        return self.raw.recv(size)

    def close(self):
        self._closed.set()
        if self.raw is not None:
            self.raw.close()

    def shutdown(self, how):
        if self.raw is not None:
            self.raw.shutdown(how)


class _TrackingTLSContext:
    """Wraps any TLS context to track/clamp the returned TLS socket by absolute deadline."""

    def __init__(self, inner, deadline: float, holder: _SocketHolder):
        self._inner = inner
        self._deadline = deadline
        self._holder = holder
        self.check_hostname = getattr(inner, 'check_hostname', None)
        self.verify_mode = getattr(inner, 'verify_mode', None)
        self.minimum_version = getattr(inner, 'minimum_version', None)

    def wrap_socket(self, raw_socket, server_hostname=None):
        raw_socket.clamp_timeout()
        raw_socket.check_open()
        tls_socket = self._inner.wrap_socket(
            raw_socket.raw, server_hostname=server_hostname, do_handshake_on_connect=False,
        )
        if tls_socket is None:
            raise_security_error('transport')
        wrapped = _DeadlineSocket(tls_socket, self._deadline)
        self._holder.add(wrapped)
        wrapped.settimeout(raw_socket._timeout)
        wrapped.check_open()
        tls_socket.do_handshake()
        return wrapped


def _wait_for_dispatch(done: threading.Event, deadline: float) -> bool:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return False
    return done.wait(remaining)


def _default_socket_factory(version):
    return socket.socket(socket.AF_INET6 if version == 6 else socket.AF_INET, socket.SOCK_STREAM)


def _default_tls_context_factory():
    try:
        context = ssl.create_default_context()
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.check_hostname = True
        context.verify_mode = ssl.CERT_REQUIRED
    except Exception:
        raise_security_error('configuration')
    return context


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
            number = float(value)
            if abs(number) > _FLOAT32_MAX:
                raise_security_error('dimension')
            try:
                packed = struct.pack('>f', number)
                rounded = struct.unpack('>f', packed)[0]
            except (OverflowError, struct.error, ValueError):
                raise_security_error('dimension')
            if type(rounded) is not float or not math.isfinite(rounded):
                raise_security_error('dimension')
            squared += rounded * rounded
            values.append(rounded)
        norm = math.sqrt(squared)
        if not math.isfinite(norm) or norm <= 0.0:
            raise_security_error('dimension')
        indexed[index] = values
    if set(indexed) != set(range(expected_count)):
        raise_security_error('transport')
    return [indexed[index] for index in range(expected_count)]


def _verify_live_work(
    c,
    *,
    workspace_id: str,
    refs: Sequence[SourceRef],
    model_version: str | None,
    generation_id: str | None,
    generation_status: str | None,
    policy_epoch: int | None,
    job_wanted: int | None,
    job_claim: str | None,
) -> None:
    """Verify live note, policy epoch, job claim and generation under the reservation lock."""
    for ref in refs:
        note = c.execute(
            'SELECT id,workspace_id,rev,body,deleted FROM notes WHERE id=%s FOR SHARE',
            (ref.source_id,),
        ).fetchone()
        if note is None:
            raise_security_error('revoked')
        if str(_value(note, 'workspace_id')) != workspace_id or bool(_value(note, 'deleted')):
            raise_security_error('revoked')
        if int(_value(note, 'rev') or 0) != ref.revision:
            raise_security_error('consent')
        if digest(_value(note, 'body') or '') != ref.content_sha256:
            raise_security_error('consent')
    if policy_epoch is not None:
        row = c.execute('SELECT version FROM access_version WHERE id=1').fetchone()
        if row is None or int(_value(row, 'version') or 0) != policy_epoch:
            raise_security_error('consent')
    if generation_id is not None:
        generation = c.execute(
            """SELECT id,workspace_id,model_version,status FROM index_generations
               WHERE id=%s AND workspace_id=%s FOR SHARE""",
            (generation_id, workspace_id),
        ).fetchone()
        if generation is None or _value(generation, 'model_version') != model_version:
            raise_security_error('consent')
        status = _value(generation, 'status')
        if generation_status is not None and status != generation_status:
            raise_security_error('consent')
        if status == 'building':
            pass
        elif status == 'published':
            head = c.execute(
                'SELECT generation_id FROM index_generation_heads WHERE workspace_id=%s FOR SHARE',
                (workspace_id,),
            ).fetchone()
            if head is None or str(_value(head, 'generation_id')) != generation_id:
                raise_security_error('consent')
        else:
            raise_security_error('consent')
    if job_wanted is not None:
        # Evaluate expiry after acquiring the row lock, even if it had to wait.
        job = c.execute(
            """WITH locked AS (
                 SELECT wanted, attempts, cancelled, error, next_try
                 FROM jobs WHERE note_id=%s FOR SHARE
               )
               SELECT 1 FROM locked WHERE wanted=%s AND error=%s AND NOT cancelled
                 AND attempts<%s AND next_try>clock_timestamp()""",
            (refs[0].source_id, job_wanted, job_claim, MAX_ATTEMPTS),
        ).fetchone()
        if job is None:
            raise_security_error('revoked')


def _state_identity(state: WorkspaceEmbeddingState) -> tuple:
    # A retained-key PUT refreshes updated_at without replacing the credential.
    key = state.config.encrypted_api_key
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
        (key.ciphertext, key.key_id, key.version) if key is not None else None,
        _value(state.approval_row, 'expires_at'),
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
    generation_status: str | None = None,
    policy_epoch: int | None = None,
    job_wanted: int | None = None,
    job_claim: str | None = None,
) -> list[list[float]]:
    """Authorize and execute one bounded external /v1/embeddings batch."""
    deadline = time.monotonic() + TOTAL_TIMEOUT
    if not external_http_enabled():
        raise_security_error('slot_disabled')
    refs = _validate_sources(sources)
    cf = connection_factory or db
    now_fn = clock or time.time
    wid = str(UUID(str(workspace_id)))
    if generation_id is not None:
        try:
            generation_id = str(UUID(str(generation_id)))
        except (ValueError, TypeError, AttributeError):
            raise_security_error('configuration')
    if generation_status is not None and (
            generation_id is None or generation_status not in ('building', 'published')):
        raise_security_error('configuration')
    if policy_epoch is not None and (type(policy_epoch) is not int or policy_epoch < 1):
        raise_security_error('configuration')
    if job_wanted is not None or job_claim is not None:
        if (type(job_wanted) is not int or job_wanted < 1
                or type(job_claim) is not str
                or re.fullmatch(r'claim:[0-9a-f]{32}', job_claim) is None
                or len(refs) != 1):
            raise_security_error('configuration')
    return _dispatch_embedding(
        wid=wid, texts=texts, refs=refs, cf=cf, now_fn=now_fn,
        socket_factory=socket_factory, tls_context_factory=tls_context_factory,
        resolver=resolver, generation_id=generation_id,
        generation_status=generation_status, policy_epoch=policy_epoch,
        job_wanted=job_wanted, job_claim=job_claim,
        query_binding=None, deadline=deadline, cancel_event=None,
    )


@dataclass(frozen=True)
class _QueryBinding:
    source: SourceRef
    user_id: str
    session_token: str
    approval_id: str
    model: str
    expected_active: str


def _session_live(c, user_id: str, session_token: str, workspace_id: str) -> bool:
    row = c.execute(
        '''SELECT 1 FROM sessions s
           JOIN app_users u ON u.id=s.user_id AND NOT u.disabled
           JOIN workspace_members m ON m.workspace_id=%s AND m.user_id=s.user_id
           WHERE s.token=%s AND s.user_id=%s AND s.expires>clock_timestamp()''',
        (workspace_id, session_token, user_id),
    ).fetchone()
    return row is not None


def _verify_query_binding(c, binding: _QueryBinding, state: WorkspaceEmbeddingState) -> int:
    """Bind ephemeral query egress to live session, workspace, approval and active head."""
    if state.approval_id != binding.approval_id:
        raise_security_error('consent')
    if state.config.model != binding.model:
        raise_security_error('configuration')
    if not _session_live(c, binding.user_id, binding.session_token, state.workspace_id):
        raise_security_error('revoked')
    head = c.execute(
        '''SELECT g.id,g.model_version,g.status FROM index_generation_heads h
           JOIN index_generations g ON g.id=h.generation_id
           WHERE h.workspace_id=%s FOR SHARE''',
        (state.workspace_id,),
    ).fetchone()
    if head is None or str(_value(head, 'id')) != binding.expected_active:
        raise_security_error('consent')
    if _value(head, 'status') != 'published' or _value(head, 'model_version') != state.model_version:
        raise_security_error('consent')
    policy = c.execute('SELECT version FROM access_version WHERE id=1').fetchone()
    version = _value(policy, 'version')
    if type(version) is not int or version < 1:
        raise_security_error('consent')
    return version


def _ephemeral_query_consent(
    state: WorkspaceEmbeddingState,
    source: SourceRef,
    *,
    now: float,
    approval: InstanceDestinationApproval,
) -> SourceEgressConsent:
    expires_at = min(approval.expires_at, now + TOTAL_TIMEOUT + CLEANUP_GRACE_SECONDS)
    consent = SourceEgressConsent(
        workspace_id=state.workspace_id,
        source_id=source.source_id,
        source_revision=source.revision,
        content_sha256=source.content_sha256,
        slot=ConnectorSlot.OPTIONAL_EMBEDDING,
        purpose=EMBEDDING_PURPOSE,
        destination_approval_id=str(state.approval_id),
        model_name=state.config.model,
        policy_version=int(state.policy_version or 0),
        consent_version=1,
        expires_at=expires_at,
        granted=True,
        revoked=False,
        explicit_confirmation='ALLOW_SOURCE_EGRESS',
    )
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
    return consent


def embed_query_text(
    workspace_id: str,
    query: Any,
    *,
    user_id: str,
    session_token: str,
    approval_id: str,
    model: str,
    expected_active: str,
    connection_factory: Callable[[], Any] | None = None,
    socket_factory: Callable[[], Any] | None = None,
    tls_context_factory: Callable[[], Any] | None = None,
    resolver: Callable[[str, int], Sequence[str]] | None = None,
    clock: Callable[[], float] | None = None,
    cancel_event: threading.Event | None = None,
) -> list[float]:
    """Embed one user-permitted query with a fresh single-use ephemeral source consent."""
    deadline = time.monotonic() + TOTAL_TIMEOUT
    if cancel_event is not None and cancel_event.is_set():
        raise_security_error('transport')
    if not external_http_enabled():
        raise_security_error('slot_disabled')
    if type(query) is not str:
        raise_security_error('configuration')
    normalized = normalize(query)
    if not normalized or len(normalized) > 500:
        raise_security_error('configuration')
    try:
        wid = str(UUID(str(workspace_id)))
        user = str(UUID(str(user_id)))
        approval = str(UUID(str(approval_id)))
        active = str(UUID(str(expected_active)))
    except (ValueError, TypeError, AttributeError):
        raise_security_error('configuration')
    if type(model) is not str or not model or len(model) > 128:
        raise_security_error('configuration')
    if type(session_token) is not str or _SHA256_RE.fullmatch(session_token) is None:
        raise_security_error('configuration')
    source = SourceRef(
        source_id=str(uuid4()),
        revision=1,
        content_sha256=digest(normalized),
    )
    source.validate()
    binding = _QueryBinding(
        source=source,
        user_id=user,
        session_token=session_token,
        approval_id=approval,
        model=model,
        expected_active=active,
    )
    vectors = _dispatch_embedding(
        wid=wid, texts=[normalized], refs=(source,),
        cf=connection_factory or db, now_fn=clock or time.time,
        socket_factory=socket_factory, tls_context_factory=tls_context_factory,
        resolver=resolver, generation_id=None, generation_status=None,
        policy_epoch=None, job_wanted=None, job_claim=None,
        query_binding=binding, deadline=deadline, cancel_event=cancel_event,
    )
    if len(vectors) != 1:
        raise_security_error('transport')
    return vectors[0]


def _dispatch_embedding(
    *,
    wid: str,
    texts: Any,
    refs: tuple[SourceRef, ...],
    cf: Callable[[], Any],
    now_fn: Callable[[], float],
    socket_factory: Callable[[], Any] | None,
    tls_context_factory: Callable[[], Any] | None,
    resolver: Callable[[str, int], Sequence[str]] | None,
    generation_id: str | None,
    generation_status: str | None,
    policy_epoch: int | None,
    job_wanted: int | None,
    job_claim: str | None,
    query_binding: _QueryBinding | None,
    deadline: float,
    cancel_event: threading.Event | None = None,
) -> list[list[float]]:
    def dispatch(cancelled, holder):
        if cancelled.is_set() or time.monotonic() >= deadline:
            raise_security_error('transport')
        with cf() as c:
            remaining_ms = int((deadline - time.monotonic()) * 1000)
            if cancelled.is_set() or remaining_ms <= 0:
                raise_security_error('transport')
            c.execute(f"SET LOCAL statement_timeout={min(5000, remaining_ms)}")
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
            approval = validate_approval_for_state(state, endpoint_url=endpoint_url, now=now)
            if query_binding is None:
                consent_rows = _latest_consents(c, wid, [item.source_id for item in refs])
                preflight_consents = _validate_latest_consents(
                    state, consent_rows, refs, now=now,
                )
                query_consent = None
                locked_policy_epoch = policy_epoch
            else:
                locked_policy_epoch = _verify_query_binding(c, query_binding, state)
                query_consent = _ephemeral_query_consent(
                    state, query_binding.source, now=now, approval=approval,
                )
                preflight_consents = [query_consent]

        if cancelled.is_set() or time.monotonic() >= deadline:
            raise_security_error('transport')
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
            if cancelled.is_set() or time.monotonic() >= deadline:
                raise_security_error('transport')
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
                        validate_approval_for_state(
                            current_state, endpoint_url=endpoint_url, now=current_now,
                        )
                        if query_binding is not None:
                            current_policy = _verify_query_binding(c, query_binding, current_state)
                            if current_policy != locked_policy_epoch:
                                raise_security_error('consent')
                            if query_consent is None or not query_consent.matches(
                                workspace_id=wid,
                                source=query_binding.source,
                                slot=ConnectorSlot.OPTIONAL_EMBEDDING,
                                purpose=EMBEDDING_PURPOSE,
                                destination_approval_id=str(current_state.approval_id),
                                model_name=current_state.config.model,
                                policy_version=int(current_state.policy_version or 0),
                                now=current_now,
                            ):
                                raise_security_error('consent')
                            current_min_consent = query_consent.consent_version
                        else:
                            current_rows = _latest_consents(
                                c, wid, [item.source_id for item in refs], lock=True,
                            )
                            current_consents = _validate_latest_consents(
                                current_state, current_rows, refs, now=current_now,
                            )
                            current_min_consent = min(item.consent_version for item in current_consents)
                        quota = c.execute(
                            """SELECT
                                 count(*) FILTER (
                                   WHERE at > clock_timestamp() - interval '1 minute'
                                 ) AS minute_count,
                                 coalesce(sum(bytes) FILTER (
                                   WHERE at > clock_timestamp() - interval '1 day'
                                 ), 0) AS day_bytes
                               FROM embedding_egress_events
                               WHERE workspace_id=%s AND approval_id=%s
                                 AND outcome IN ('reserved','allow','error')""",
                            (wid, str(current_state.approval_id)),
                        ).fetchone()
                        minute_count = int(_value(quota, 'minute_count', 0) or 0)
                        day_bytes = int(_value(quota, 'day_bytes', 0) or 0)
                        if query_binding is None:
                            _verify_live_work(
                                c,
                                workspace_id=wid,
                                refs=refs,
                                model_version=current_state.model_version,
                                generation_id=generation_id,
                                generation_status=generation_status,
                                policy_epoch=policy_epoch,
                                job_wanted=job_wanted,
                                job_claim=job_claim,
                            )
                        if (minute_count + 1 > current_state.requests_per_minute
                                or day_bytes + reserved_bytes > current_state.bytes_per_day):
                            decision_code = 'consent'
                        elif cancelled.is_set() or time.monotonic() >= deadline:
                            decision_code = 'transport'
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
        base_resolver = resolver or _default_resolver

        def deadline_resolver(host: str, port: int) -> Sequence[str]:
            if cancelled.is_set() or time.monotonic() >= deadline:
                raise_security_error('transport')
            ips = base_resolver(host, port)
            if cancelled.is_set() or time.monotonic() >= deadline:
                raise_security_error('transport')
            return ips

        gate = EgressGate(
            allowlist=allowlist,
            resolver=deadline_resolver,
            live_authorizer=live_authorizer,
            clock=now_fn,
        )
        key_buffer: bytearray | None = None
        auth_buffer: bytearray | None = None
        dispatch_outcome = 'error'
        dispatch_reason = 'transport'
        try:
            def tracked_socket_factory():
                if cancelled.is_set() or time.monotonic() >= deadline:
                    raise_security_error('transport')
                raw = socket_factory() if socket_factory else None
                if socket_factory and raw is None:
                    raise_security_error('transport')
                wrapped = _DeadlineSocket(raw, deadline)
                holder.add(wrapped)
                return wrapped

            def tracked_tls_context_factory():
                if cancelled.is_set() or time.monotonic() >= deadline:
                    raise_security_error('transport')
                context = (tls_context_factory or _default_tls_context_factory)()
                if context is None:
                    raise_security_error('configuration')
                return _TrackingTLSContext(context, deadline, holder)

            if cancelled.is_set() or time.monotonic() >= deadline:
                raise_security_error('transport')
            try:
                key_buffer = decrypt_secret(state.config.encrypted_api_key)
            except LocalCustodyError:
                dispatch_reason = 'custody'
                raise_security_error('custody')
            auth_buffer = bytearray(b'Bearer ')
            auth_buffer.extend(key_buffer)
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
                socket_factory=tracked_socket_factory,
                tls_context_factory=tracked_tls_context_factory,
            )
            if response.status_code != 200:
                dispatch_reason = 'transport'
                raise_security_error('transport')
            vectors = validate_embedding_response(
                response.body,
                expected_model=state.config.model,
                expected_count=len(request.payload['input']),
                expected_dimension=EMBEDDING_DIMENSION,
            )
            dispatch_outcome = 'allow'
            dispatch_reason = 'ok'
            return vectors
        except SecurityError as error:
            dispatch_reason = error.code
            raise_security_error(error.code)
        except Exception:
            dispatch_reason = 'transport'
            raise_security_error('transport')
        finally:
            if key_buffer is not None:
                scrub_bytearray(key_buffer)
            if auth_buffer is not None:
                scrub_bytearray(auth_buffer)
            event_id = reservation.get('event_id')
            if event_id:
                try:
                    safe_reason = (
                        dispatch_reason
                        if _POLICY_VERSION_RE.fullmatch(str(dispatch_reason))
                        else 'error'
                    )
                    with cf() as c:
                        c.execute(
                            """UPDATE embedding_egress_events
                               SET outcome=%s, reason=%s WHERE id=%s""",
                            (dispatch_outcome, safe_reason, event_id),
                        )
                except Exception:
                    pass

    return _run_bounded(dispatch, deadline, cancel_event)


class _DispatchCancellation:
    """Event-like cancellation state that also observes the request cancel signal."""

    def __init__(self, external: threading.Event | None):
        self._external = external
        self._internal = threading.Event()

    def is_set(self) -> bool:
        return self._internal.is_set() or (
            self._external is not None and self._external.is_set()
        )

    def set(self) -> None:
        self._internal.set()


def _wait_for_dispatch_or_cancel(
    done: threading.Event, deadline: float, cancel_event: threading.Event,
) -> bool:
    while True:
        if done.is_set():
            return True
        if cancel_event.is_set():
            return False
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return done.is_set()
        done.wait(min(remaining, 0.02))


def _run_bounded(dispatch, deadline, cancel_event=None):
    cancelled = _DispatchCancellation(cancel_event)
    started = threading.Event()
    done = threading.Event()
    holder = _SocketHolder()
    outcome: dict[str, Any] = {}

    def worker_entry():
        # Only the worker admits and releases. An interrupted Thread.start()
        # cancels the handoff even if the native thread is already running.
        started.wait()
        if cancelled.is_set():
            return
        try:
            with _ADMISSION_LOCK:
                if len(_ACTIVE_DISPATCHES) >= MAX_CONCURRENT_DISPATCHES:
                    raise_security_error('transport')
                _ACTIVE_DISPATCHES.add(thread)
            outcome['result'] = dispatch(cancelled, holder)
        except BaseException as error:
            outcome['error'] = error
        finally:
            holder.close()
            with _ADMISSION_LOCK:
                _ACTIVE_DISPATCHES.discard(thread)
            done.set()

    thread = threading.Thread(target=worker_entry, name='graphstead-external-embedding', daemon=True)
    try:
        thread.start()
        started.set()
        if cancel_event is None:
            finished = _wait_for_dispatch(done, deadline)
        else:
            finished = _wait_for_dispatch_or_cancel(done, deadline, cancel_event)
    except BaseException:
        cancelled.set()
        started.set()
        holder.close()
        raise
    if not finished:
        cancelled.set()
        holder.close()
        if holder.had_sockets:
            done.wait(CLEANUP_GRACE_SECONDS)
        raise_security_error('transport')
    error = outcome.get('error')
    if error is not None:
        if isinstance(error, SecurityError):
            raise_security_error(error.code)
        if isinstance(error, Exception):
            raise_security_error('transport')
        try:
            error.__cause__ = None
            error.__context__ = None
        except Exception:
            pass
        raise error
    if 'result' not in outcome:
        raise_security_error('transport')
    return outcome['result']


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
        approval = validate_approval_for_state(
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
    expected_consents: Mapping[str, Any] | None = None,
    now: float | None = None,
) -> float:
    """Revalidate live policy under POLICY_LOCK and return the earliest expiry."""
    if not external_http_enabled():
        raise_security_error('slot_disabled')
    refs = _validate_sources(sources)
    current = load_workspace_state(c, state.workspace_id, lock=True)
    if _state_identity(current) != _state_identity(state):
        raise_security_error('consent')
    rows = _latest_consents(
        c, current.workspace_id, [item.source_id for item in refs], lock=True,
    )
    if expected_consents is not None and rows != expected_consents:
        raise_security_error('consent')
    current_now = time.time() if now is None else now
    approval = validate_approval_for_state(
        current, endpoint_url=canonical_external_endpoint(current.config), now=current_now,
    )
    consents = _validate_latest_consents(current, rows, refs, now=current_now)
    return min(approval.expires_at, *(item.expires_at for item in consents))
