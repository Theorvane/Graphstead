"""Default-OFF, zero-persistence ephemeral awareness contract and TTL registry.

Tracking: Graphstead issue #46 (parent C2 #25).

This module defines the pure wire schema, strict validator, server-assigned
opaque handle generator, editor-only visibility barrier, default-ON opt-out
preference, live document-authorization exposure barrier, multi-scope
quotas/rate limits, monotonic TTL expiry, and immediate revocation cleanup for
ephemeral collaborative awareness.

Security invariants:
- Default-OFF deployment gate: AwarenessConfig.enabled defaults to False and
  fails closed until WSS integration and explicit enablement.
- Editor-only visibility: only principals with live edit permission on the
  exact same document may publish presence or read/receive participant frames.
  Viewers and unauthorized principals receive zero handles, display names,
  cursors, or counts.
- Default-ON opt-out preference (only once enabled): users share bounded
  validated display name and cursor by default; opting out immediately purges
  all active presence across tabs and blocks publishes until re-enabled.
- Zero persistence: pure in-memory ephemeral state only; never writes to
  PostgreSQL, S3, Neo4j, disk, caches, or logs, and refuses pickle/serialization.
- Strict allowlist: rejects arbitrary JSON keys, deep nesting, duplicate JSON
  keys, NaN/Infinity, oversized payloads, invalid relative positions, and
  unknown roots. Optional display_name is bounded and validated.
- Opaque identity: server-assigned per-document CSPRNG handles and handle-derived
  safe palette tokens; never leaks user ID, email, session token, IP, role, or
  cross-document linkable identity. Display names are never auto-populated from
  account identifiers.
- Live exposure barrier: every opt-in, publish, read, and fanout invokes the
  live authorization callback; ordinary callback exceptions are converted to
  detached sanitized errors (`from None`) with zero hidden-note participant
  discovery, while BaseException (e.g. KeyboardInterrupt) propagates intact.
- Immediate revocation: purge hooks clear entries and subscriptions immediately
  across multi-tab sessions on opt-out, disconnect, logout, password change,
  access revocation, epoch change, or access_version bump; the opt-out
  preference record is reclaimed by purge_all().

C1 WebSocket transport (`app/collaboration_transport.py`) remains untouched and
continues to reject awareness frames until security review and owner enablement.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import hashlib
import json
import math
import secrets
import threading
import time
from typing import Any, Callable, Iterable, Literal
import unicodedata
from uuid import UUID

AWARENESS_PROTOCOL = "graphstead-awareness-v1"
AWARENESS_SCHEMA_VERSION = 1
PERSISTENCE_MODE = "ephemeral_memory_only"

ALLOWED_ROOTS = frozenset({"body", "title"})
ALLOWED_STATES = frozenset({"active", "clear"})
ALLOWED_ANCHOR_KINDS = frozenset({"item", "start", "end"})
ALLOWED_ASSOC_VALUES = frozenset({-1, 0})
ALLOWED_ROLES = frozenset({"owner", "editor", "viewer", "none"})
WRITABLE_ROLES = frozenset({"owner", "editor"})
ALLOWED_ACTIONS = frozenset({"opt_in", "publish", "read"})

SAFE_PALETTE: tuple[str, ...] = (
    "coral",
    "amber",
    "teal",
    "cobalt",
    "plum",
    "olive",
    "crimson",
    "slate",
)

HANDLE_PREFIX = "ah_"
MAX_FRAME_BYTES = 2048
MIN_CONFIG_FRAME_BYTES = 256
MAX_CONFIG_FRAME_BYTES = 4096
MAX_JSON_DEPTH = 4
MAX_CRDT_CLIENT_ID = (1 << 53) - 1
MAX_CRDT_CLOCK = 0x7FFFFFFF
MIN_TTL_SECONDS = 1.0
DEFAULT_TTL_SECONDS = 30.0
MAX_TTL_SECONDS = 60.0
MIN_RATE_WINDOW_SECONDS = 0.1
MAX_RATE_WINDOW_SECONDS = 60.0
MAX_IDENTIFIER_CHARS = 128
MAX_DISPLAY_NAME_CHARS = 64
MAX_DISPLAY_NAME_BYTES = 128

VALID_ERROR_CODES = frozenset(
    {
        "awareness_disabled",
        "unauthorized",
        "forbidden_viewer",
        "consent_required",
        "invalid_message",
        "protocol_mismatch",
        "epoch_changed",
        "capacity",
        "rate_limited",
    }
)


class AwarenessError(Exception):
    """Sanitized, detached awareness protocol error with a fixed code."""

    def __init__(self, code: str, *, document_denied: bool = False) -> None:
        safe_code = code if isinstance(code, str) and code in VALID_ERROR_CODES else "unauthorized"
        super().__init__(safe_code)
        self.code = safe_code
        self.document_denied = bool(document_denied)


def _is_strict_int(value: Any) -> bool:
    return type(value) is int


def _is_finite_number(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def _validate_uuid(value: Any, *, error_code: str = "invalid_message") -> str:
    if type(value) is not str or len(value) != 36:
        raise AwarenessError(error_code)
    try:
        parsed = UUID(value)
    except ValueError:
        raise AwarenessError(error_code) from None
    canonical = str(parsed)
    if value.lower() != canonical:
        raise AwarenessError(error_code)
    return canonical


def _validate_identifier(value: Any, *, error_code: str = "invalid_message") -> str:
    if type(value) is not str or not value or len(value) > MAX_IDENTIFIER_CHARS:
        raise AwarenessError(error_code)
    if value.strip() != value:
        raise AwarenessError(error_code)
    try:
        value.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        raise AwarenessError(error_code) from None
    for ch in value:
        codepoint = ord(ch)
        if codepoint < 0x21 or codepoint == 0x7F or (0x80 <= codepoint <= 0x9F):
            raise AwarenessError(error_code)
    return value


def _validate_display_name(value: Any) -> str:
    if type(value) is not str:
        raise AwarenessError("invalid_message")
    for ch in value:
        codepoint = ord(ch)
        if codepoint < 0x20 or codepoint == 0x7F or (0x80 <= codepoint <= 0x9F):
            raise AwarenessError("invalid_message")
        if codepoint in (0x2028, 0x2029):
            raise AwarenessError("invalid_message")
        if unicodedata.category(ch) in ("Cc", "Cf", "Cs", "Co", "Cn"):
            raise AwarenessError("invalid_message")
        if 0x202A <= codepoint <= 0x202E or 0x2066 <= codepoint <= 0x2069:
            raise AwarenessError("invalid_message")
    cleaned = value.strip(" ")
    if not cleaned or cleaned.isspace() or len(cleaned) > MAX_DISPLAY_NAME_CHARS:
        raise AwarenessError("invalid_message")
    if "@" in cleaned:
        raise AwarenessError("invalid_message")
    try:
        encoded = cleaned.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        raise AwarenessError("invalid_message") from None
    if len(encoded) > MAX_DISPLAY_NAME_BYTES:
        raise AwarenessError("invalid_message")
    return cleaned


def _reject_json_constant(token: str) -> Any:
    raise AwarenessError("invalid_message")


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise AwarenessError("invalid_message")
        result[key] = value
    return result


def _check_json_depth(value: Any, depth: int = 0) -> None:
    if depth > MAX_JSON_DEPTH:
        raise AwarenessError("invalid_message")
    if isinstance(value, dict):
        for k, v in value.items():
            if type(k) is not str:
                raise AwarenessError("invalid_message")
            _check_json_depth(v, depth + 1)
    elif isinstance(value, list):
        raise AwarenessError("invalid_message")
    elif type(value) is float:
        # No floating-point values are permitted anywhere in the awareness schema.
        raise AwarenessError("invalid_message")
    elif value is not None and type(value) not in (str, int, bool):
        raise AwarenessError("invalid_message")


def _color_for_handle(handle: str) -> str:
    digest = hashlib.sha256(handle.encode("ascii")).digest()
    return SAFE_PALETTE[digest[0] % len(SAFE_PALETTE)]


def _generate_opaque_handle() -> str:
    return HANDLE_PREFIX + secrets.token_hex(16)


@dataclass(frozen=True)
class DocumentKey:
    """Isolated scope key for an awareness room (one document epoch per tenant)."""

    tenant_id: str
    workspace_id: str
    note_id: str
    epoch: str

    def __post_init__(self) -> None:
        object.__setattr__(self, "tenant_id", _validate_identifier(self.tenant_id))
        object.__setattr__(self, "workspace_id", _validate_uuid(self.workspace_id))
        object.__setattr__(self, "note_id", _validate_uuid(self.note_id))
        object.__setattr__(self, "epoch", _validate_uuid(self.epoch))


@dataclass(frozen=True)
class AwarenessActor:
    """Server-side connection principal passed to awareness operations.

    Intentionally excludes email, IP address, cookies, tokens, and caller-claimed
    roles: role and permission always come from the live authorization callback.
    """

    tenant_id: str
    workspace_id: str
    note_id: str
    epoch: str
    user_id: str
    session_id: str
    connection_id: str
    display_name: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "tenant_id", _validate_identifier(self.tenant_id))
        object.__setattr__(self, "workspace_id", _validate_uuid(self.workspace_id))
        object.__setattr__(self, "note_id", _validate_uuid(self.note_id))
        object.__setattr__(self, "epoch", _validate_uuid(self.epoch))
        object.__setattr__(self, "user_id", _validate_identifier(self.user_id))
        object.__setattr__(self, "session_id", _validate_identifier(self.session_id))
        object.__setattr__(self, "connection_id", _validate_identifier(self.connection_id))
        if self.display_name is not None:
            object.__setattr__(self, "display_name", _validate_display_name(self.display_name))

    @property
    def document_key(self) -> DocumentKey:
        return DocumentKey(
            tenant_id=self.tenant_id,
            workspace_id=self.workspace_id,
            note_id=self.note_id,
            epoch=self.epoch,
        )

    @property
    def preference_key(self) -> tuple[str, str]:
        return (self.tenant_id, self.user_id)


@dataclass(frozen=True)
class AuthorizationRequest:
    """Input to the live document-authorization callback."""

    tenant_id: str
    workspace_id: str
    note_id: str
    epoch: str
    user_id: str
    session_id: str
    connection_id: str
    action: Literal["opt_in", "publish", "read"]


@dataclass(frozen=True)
class AuthorizationDecision:
    """Result returned by the live document-authorization callback."""

    allowed: bool
    can_read: bool = False
    can_write: bool = False
    role: str = "none"
    session_active: bool = False
    access_version: int = 0


Authorizer = Callable[[AuthorizationRequest], AuthorizationDecision]


@dataclass(frozen=True)
class AwarenessPreference:
    """Per-user awareness preference; default ON once the deployment gate is enabled."""

    tenant_id: str
    user_id: str
    opted_in: bool = True
    opt_out: bool = False
    display_name: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "tenant_id", _validate_identifier(self.tenant_id))
        object.__setattr__(self, "user_id", _validate_identifier(self.user_id))
        if type(self.opted_in) is not bool or type(self.opt_out) is not bool:
            raise ValueError("opted_in and opt_out must be strict bools")
        if self.opt_out:
            object.__setattr__(self, "opted_in", False)
        elif not self.opted_in:
            object.__setattr__(self, "opt_out", True)
        if self.display_name is not None:
            object.__setattr__(self, "display_name", _validate_display_name(self.display_name))


@dataclass(frozen=True)
class RelativeAnchor:
    """Bounded Yjs-compatible relative-position anchor."""

    kind: Literal["item", "start", "end"]
    assoc: int
    client: int | None = None
    clock: int | None = None

    def __post_init__(self) -> None:
        if type(self.kind) is not str or self.kind not in ALLOWED_ANCHOR_KINDS:
            raise AwarenessError("invalid_message")
        if not _is_strict_int(self.assoc) or self.assoc not in ALLOWED_ASSOC_VALUES:
            raise AwarenessError("invalid_message")
        if self.kind == "item":
            if not _is_strict_int(self.client) or not (0 <= self.client <= MAX_CRDT_CLIENT_ID):
                raise AwarenessError("invalid_message")
            if not _is_strict_int(self.clock) or not (0 <= self.clock <= MAX_CRDT_CLOCK):
                raise AwarenessError("invalid_message")
        else:
            if self.client is not None or self.clock is not None:
                raise AwarenessError("invalid_message")

    def to_wire(self) -> dict[str, Any]:
        if self.kind == "item":
            return {
                "kind": "item",
                "client": self.client,
                "clock": self.clock,
                "assoc": self.assoc,
            }
        return {"kind": self.kind, "assoc": self.assoc}


@dataclass(frozen=True)
class RelativeSelection:
    """Bounded cursor/selection bound to a single canonical source root."""

    root: Literal["body", "title"]
    anchor: RelativeAnchor
    head: RelativeAnchor

    def __post_init__(self) -> None:
        if type(self.root) is not str or self.root not in ALLOWED_ROOTS:
            raise AwarenessError("invalid_message")
        if not isinstance(self.anchor, RelativeAnchor) or not isinstance(self.head, RelativeAnchor):
            raise AwarenessError("invalid_message")

    def to_wire(self) -> dict[str, Any]:
        return {
            "root": self.root,
            "anchor": self.anchor.to_wire(),
            "head": self.head.to_wire(),
        }


@dataclass(frozen=True)
class AwarenessFrame:
    """Validated inbound awareness wire frame."""

    version: int
    epoch: str
    state: Literal["active", "clear"]
    selection: RelativeSelection | None
    display_name: str | None = None


def _validate_anchor_wire(raw: Any) -> RelativeAnchor:
    if type(raw) is not dict:
        raise AwarenessError("invalid_message")
    kind = raw.get("kind")
    if type(kind) is not str or kind not in ALLOWED_ANCHOR_KINDS:
        raise AwarenessError("invalid_message")
    keys = set(raw.keys())
    if kind == "item":
        if keys != {"kind", "client", "clock", "assoc"}:
            raise AwarenessError("invalid_message")
        return RelativeAnchor(
            kind="item",
            client=raw["client"],
            clock=raw["clock"],
            assoc=raw["assoc"],
        )
    if keys != {"kind", "assoc"}:
        raise AwarenessError("invalid_message")
    return RelativeAnchor(kind=kind, assoc=raw["assoc"])


def _validate_selection_wire(raw: Any) -> RelativeSelection:
    if type(raw) is not dict:
        raise AwarenessError("invalid_message")
    if set(raw.keys()) != {"root", "anchor", "head"}:
        raise AwarenessError("invalid_message")
    root = raw["root"]
    if type(root) is not str or root not in ALLOWED_ROOTS:
        raise AwarenessError("invalid_message")
    anchor = _validate_anchor_wire(raw["anchor"])
    head = _validate_anchor_wire(raw["head"])
    return RelativeSelection(root=root, anchor=anchor, head=head)


def validate_awareness_frame(
    raw_frame: bytes | bytearray | str | dict[str, Any],
    *,
    expected_epoch: str | None = None,
    max_bytes: int = MAX_FRAME_BYTES,
) -> AwarenessFrame:
    """Strictly validate an untrusted awareness frame against the v1 allowlist.

    Rejects:
    - payloads exceeding bounded UTF-8 byte size (`capacity`);
    - invalid UTF-8 / lone surrogates, non-object JSON, duplicate JSON keys,
      NaN/Infinity, floats, lists, deep nesting (`invalid_message`);
    - unknown top-level or nested keys (`invalid_message`);
    - unsupported schema version (`protocol_mismatch`);
    - mismatched document epoch (`epoch_changed`);
    - out-of-range, negative, or malformed relative-position anchors (`invalid_message`).
    """
    if not _is_strict_int(max_bytes) or not (MIN_CONFIG_FRAME_BYTES <= max_bytes <= MAX_CONFIG_FRAME_BYTES):
        raise AwarenessError("invalid_message")

    canonical_expected_epoch = (
        _validate_uuid(expected_epoch) if expected_epoch is not None else None
    )

    if isinstance(raw_frame, (bytes, bytearray)):
        if len(raw_frame) > max_bytes:
            raise AwarenessError("capacity")
        try:
            text = bytes(raw_frame).decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            raise AwarenessError("invalid_message") from None
        try:
            payload = json.loads(
                text,
                parse_constant=_reject_json_constant,
                object_pairs_hook=_no_duplicate_keys,
            )
        except AwarenessError:
            raise
        except (ValueError, RecursionError):
            raise AwarenessError("invalid_message") from None
    elif type(raw_frame) is str:
        try:
            encoded = raw_frame.encode("utf-8", errors="strict")
        except UnicodeEncodeError:
            raise AwarenessError("invalid_message") from None
        if len(encoded) > max_bytes:
            raise AwarenessError("capacity")
        try:
            payload = json.loads(
                raw_frame,
                parse_constant=_reject_json_constant,
                object_pairs_hook=_no_duplicate_keys,
            )
        except AwarenessError:
            raise
        except (ValueError, RecursionError):
            raise AwarenessError("invalid_message") from None
    elif type(raw_frame) is dict:
        _check_json_depth(raw_frame)
        try:
            serialized = json.dumps(
                raw_frame,
                separators=(",", ":"),
                ensure_ascii=False,
                allow_nan=False,
            ).encode("utf-8", errors="strict")
        except (TypeError, ValueError, RecursionError, UnicodeEncodeError):
            raise AwarenessError("invalid_message") from None
        if len(serialized) > max_bytes:
            raise AwarenessError("capacity")
        payload = raw_frame
    else:
        raise AwarenessError("invalid_message")

    if type(payload) is not dict:
        raise AwarenessError("invalid_message")
    _check_json_depth(payload)

    if payload.get("type") != "awareness":
        raise AwarenessError("invalid_message")

    version = payload.get("version")
    if not _is_strict_int(version):
        raise AwarenessError("invalid_message")
    if version != AWARENESS_SCHEMA_VERSION:
        raise AwarenessError("protocol_mismatch")

    state = payload.get("state")
    if type(state) is not str or state not in ALLOWED_STATES:
        raise AwarenessError("invalid_message")

    keys = set(payload.keys())
    if state == "clear":
        if keys != {"type", "version", "epoch", "state"}:
            raise AwarenessError("invalid_message")
        selection = None
        display_name = None
    else:
        required = {"type", "version", "epoch", "state"}
        allowed = required | {"selection", "display_name"}
        if not required.issubset(keys) or not keys.issubset(allowed):
            raise AwarenessError("invalid_message")
        raw_selection = payload.get("selection")
        selection = None if raw_selection is None else _validate_selection_wire(raw_selection)
        if "display_name" in payload:
            display_name = _validate_display_name(payload["display_name"])
        else:
            display_name = None

    epoch = _validate_uuid(payload.get("epoch"))
    if canonical_expected_epoch is not None and epoch != canonical_expected_epoch:
        raise AwarenessError("epoch_changed")

    return AwarenessFrame(
        version=version,
        epoch=epoch,
        state=state,
        selection=selection,
        display_name=display_name,
    )


@dataclass(frozen=True)
class AwarenessConfig:
    """Configuration for EphemeralAwarenessRegistry.

    Deployment gate strictly fails closed (`enabled=False`). Once enabled,
    editor-only visibility and default-ON opt-out preferences apply.
    """

    enabled: bool = False
    reverify_participants_on_read: bool = True
    ttl_seconds: float = DEFAULT_TTL_SECONDS
    max_frame_bytes: int = MAX_FRAME_BYTES
    max_participants_per_document: int = 16
    max_participants_per_user: int = 4
    max_participants_per_tenant: int = 64
    max_connections_per_user_per_document: int = 4
    rate_window_seconds: float = 1.0
    max_frames_per_window_per_connection: int = 10
    max_frames_per_window_per_user: int = 20
    max_frames_per_window_per_document: int = 60
    max_frames_per_window_per_tenant: int = 200

    def __post_init__(self) -> None:
        for flag_name in ("enabled", "reverify_participants_on_read"):
            if type(getattr(self, flag_name)) is not bool:
                raise ValueError(f"{flag_name} must be a strict bool")
        if not _is_finite_number(self.ttl_seconds) or not (
            MIN_TTL_SECONDS <= float(self.ttl_seconds) <= MAX_TTL_SECONDS
        ):
            raise ValueError("ttl_seconds out of allowed range")
        if not _is_strict_int(self.max_frame_bytes) or not (
            MIN_CONFIG_FRAME_BYTES <= self.max_frame_bytes <= MAX_CONFIG_FRAME_BYTES
        ):
            raise ValueError("max_frame_bytes out of allowed range")
        if not _is_finite_number(self.rate_window_seconds) or not (
            MIN_RATE_WINDOW_SECONDS <= float(self.rate_window_seconds) <= MAX_RATE_WINDOW_SECONDS
        ):
            raise ValueError("rate_window_seconds out of allowed range")
        for cap_name in (
            "max_participants_per_document",
            "max_participants_per_user",
            "max_participants_per_tenant",
            "max_connections_per_user_per_document",
            "max_frames_per_window_per_connection",
            "max_frames_per_window_per_user",
            "max_frames_per_window_per_document",
            "max_frames_per_window_per_tenant",
        ):
            val = getattr(self, cap_name)
            if not _is_strict_int(val) or val < 1 or val > 10000:
                raise ValueError(f"{cap_name} must be an int in [1, 10000]")


@dataclass(frozen=True)
class ParticipantView:
    """Sanitized outbound participant view containing zero private account data."""

    handle: str
    color: str
    selection: RelativeSelection | None
    ttl_remaining_ms: int
    display_name: str | None = None

    def to_wire(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "handle": self.handle,
            "color": self.color,
            "selection": self.selection.to_wire() if self.selection is not None else None,
            "ttl_remaining_ms": self.ttl_remaining_ms,
        }
        if self.display_name is not None:
            payload["display_name"] = self.display_name
        return payload


@dataclass(frozen=True)
class FanoutDelivery:
    """Single authorized outbound awareness delivery for one subscriber connection."""

    connection_id: str
    payload: dict[str, Any]


@dataclass(frozen=True)
class FanoutResult:
    """Authorized fanout batch plus connections evicted by the live barrier."""

    deliveries: tuple[FanoutDelivery, ...]
    evicted_connections: tuple[str, ...]


@dataclass(frozen=True)
class PublishResult:
    """Result of publishing or clearing awareness state."""

    action: Literal["upsert", "remove", "noop"]
    handle: str | None
    seq: int
    epoch: str
    participant: ParticipantView | None
    fanout: FanoutResult


@dataclass(frozen=True)
class PurgeResult:
    """Summary of immediately purged ephemeral handles, connections, and preferences."""

    purged_handles: dict[DocumentKey, tuple[str, ...]]
    purged_connections: tuple[str, ...]
    purged_consents: int


@dataclass
class _PresenceEntry:
    actor: AwarenessActor
    handle: str
    color: str
    selection: RelativeSelection | None
    updated_at: float
    expires_at: float
    access_version: int
    display_name: str | None


class EphemeralAwarenessRegistry:
    """Pure in-memory, default-OFF, live-authorized ephemeral awareness registry.

    Zero persistence: no database, object store, file, or logging side effects.
    """

    def __init__(
        self,
        authorizer: Authorizer,
        *,
        config: AwarenessConfig | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if not callable(authorizer):
            raise TypeError("authorizer must be callable")
        if not callable(clock):
            raise TypeError("clock must be callable")
        self._authorizer = authorizer
        self._config = config if config is not None else AwarenessConfig()
        self._clock = clock
        self._lock = threading.RLock()

        # Pure in-memory ephemeral state.
        self._entries: dict[DocumentKey, dict[str, _PresenceEntry]] = {}
        self._subscribers: dict[DocumentKey, dict[str, AwarenessActor]] = {}
        self._consents: dict[tuple[str, str], AwarenessPreference] = {}
        self._doc_seq: dict[DocumentKey, int] = {}

        # Sliding monotonic frame-rate buckets.
        self._conn_rates: dict[str, deque[float]] = {}
        self._user_rates: dict[tuple[str, str], deque[float]] = {}
        self._doc_rates: dict[DocumentKey, deque[float]] = {}
        self._tenant_rates: dict[str, deque[float]] = {}

        # Monotonic access-version floors and revocation generation counter.
        self._global_min_access_version = 0
        self._tenant_min_access_version: dict[str, int] = {}
        self._workspace_min_access_version: dict[tuple[str | None, str], int] = {}
        self._note_min_access_version: dict[tuple[str | None, str | None, str], int] = {}
        self._user_min_access_version: dict[tuple[str | None, str], int] = {}
        self._revocation_gen = 0

    def __getstate__(self) -> Any:
        raise TypeError("EphemeralAwarenessRegistry cannot be serialized or persisted")

    def __reduce__(self) -> Any:
        raise TypeError("EphemeralAwarenessRegistry cannot be serialized or persisted")

    @property
    def config(self) -> AwarenessConfig:
        return self._config

    @property
    def enabled(self) -> bool:
        return self._config.enabled

    def _require_enabled(self) -> None:
        if not self._config.enabled:
            raise AwarenessError("awareness_disabled")

    def _now(self) -> float:
        now = self._clock()
        if not _is_finite_number(now):
            raise AwarenessError("unauthorized")
        return float(now)

    def _effective_min_access_version_locked(self, actor: AwarenessActor) -> int:
        return max(
            self._global_min_access_version,
            self._tenant_min_access_version.get(actor.tenant_id, 0),
            self._workspace_min_access_version.get((actor.tenant_id, actor.workspace_id), 0),
            self._workspace_min_access_version.get((None, actor.workspace_id), 0),
            self._note_min_access_version.get((actor.tenant_id, actor.workspace_id, actor.note_id), 0),
            self._note_min_access_version.get((actor.tenant_id, None, actor.note_id), 0),
            self._note_min_access_version.get((None, actor.workspace_id, actor.note_id), 0),
            self._note_min_access_version.get((None, None, actor.note_id), 0),
            self._user_min_access_version.get((actor.tenant_id, actor.user_id), 0),
            self._user_min_access_version.get((None, actor.user_id), 0),
        )

    def _evaluate_authorizer(
        self,
        actor: AwarenessActor,
        action: Literal["opt_in", "publish", "read"],
    ) -> AuthorizationDecision:
        """Run the live authorization callback fail-closed.

        Ordinary `Exception` instances are caught and converted into a detached
        sanitized `AwarenessError('unauthorized') from None`.
        `BaseException` subclasses (e.g., KeyboardInterrupt, SystemExit) are
        never caught and propagate unchanged.
        """
        request = AuthorizationRequest(
            tenant_id=actor.tenant_id,
            workspace_id=actor.workspace_id,
            note_id=actor.note_id,
            epoch=actor.epoch,
            user_id=actor.user_id,
            session_id=actor.session_id,
            connection_id=actor.connection_id,
            action=action,
        )
        decision: AuthorizationDecision | None = None
        policy_failed = False
        try:
            decision = self._authorizer(request)
        except Exception:
            policy_failed = True
        if policy_failed:
            raise AwarenessError("unauthorized") from None

        if not isinstance(decision, AuthorizationDecision):
            raise AwarenessError("unauthorized")
        if (
            type(decision.allowed) is not bool
            or type(decision.can_read) is not bool
            or type(decision.can_write) is not bool
            or type(decision.session_active) is not bool
            or not _is_strict_int(decision.access_version)
            or decision.access_version < 0
            or type(decision.role) is not str
            or decision.role not in ALLOWED_ROLES
        ):
            raise AwarenessError("unauthorized")

        if (
            not decision.allowed
            or not decision.session_active
            or not decision.can_read
            or decision.role == "none"
        ):
            raise AwarenessError(
                "unauthorized",
                document_denied=decision.session_active is True,
            )

        with self._lock:
            min_version = self._effective_min_access_version_locked(actor)
        if decision.access_version < min_version:
            raise AwarenessError(
                "unauthorized",
                document_denied=decision.session_active is True,
            )

        return decision

    def _authorize_publish_decision(self, decision: AuthorizationDecision) -> bool:
        return decision.role in WRITABLE_ROLES and decision.can_write

    def _authorize_read_decision(self, decision: AuthorizationDecision) -> bool:
        # Owner policy (item 1814 e24282): editor-only visibility, never viewers.
        return (
            decision.can_read
            and decision.can_write
            and decision.role in WRITABLE_ROLES
        )

    def _next_seq_locked(self, doc_key: DocumentKey) -> int:
        seq = self._doc_seq.get(doc_key, 0) + 1
        self._doc_seq[doc_key] = seq
        return seq

    def _prune_inactive_doc_seq_locked(self, candidates: Iterable[DocumentKey] | None = None) -> None:
        keys = list(self._doc_seq) if candidates is None else list(candidates)
        for doc_key in keys:
            if doc_key not in self._entries and doc_key not in self._subscribers:
                self._doc_seq.pop(doc_key, None)

    def _entry_to_view(self, entry: _PresenceEntry, now: float) -> ParticipantView:
        remaining_ms = max(0, min(int(round(self._config.ttl_seconds * 1000)), int(round((entry.expires_at - now) * 1000))))
        return ParticipantView(
            handle=entry.handle,
            color=entry.color,
            selection=entry.selection,
            ttl_remaining_ms=remaining_ms,
            display_name=entry.display_name,
        )

    def _purge_expired_locked(self, now: float) -> dict[DocumentKey, tuple[str, ...]]:
        removed: dict[DocumentKey, tuple[str, ...]] = {}
        empty_docs: list[DocumentKey] = []
        for doc_key, room in self._entries.items():
            expired_conns = [
                conn_id for conn_id, entry in room.items() if now >= entry.expires_at
            ]
            if expired_conns:
                handles = tuple(room.pop(conn_id).handle for conn_id in expired_conns)
                removed[doc_key] = handles
            if not room:
                empty_docs.append(doc_key)
        for doc_key in empty_docs:
            self._entries.pop(doc_key, None)
        self._prune_inactive_doc_seq_locked()

        # Prune stale rate-limit buckets to keep memory bounded.
        cutoff = now - float(self._config.rate_window_seconds)
        for bucket_map in (self._conn_rates, self._user_rates, self._doc_rates, self._tenant_rates):
            empty_keys = []
            for key, timestamps in bucket_map.items():
                while timestamps and timestamps[0] <= cutoff:
                    timestamps.popleft()
                if not timestamps:
                    empty_keys.append(key)
            for key in empty_keys:
                bucket_map.pop(key, None)

        return removed

    def _check_and_record_rate_locked(self, actor: AwarenessActor, now: float) -> None:
        cutoff = now - float(self._config.rate_window_seconds)
        doc_key = actor.document_key
        user_key = (actor.tenant_id, actor.user_id)

        buckets = (
            (self._conn_rates, actor.connection_id, self._config.max_frames_per_window_per_connection),
            (self._user_rates, user_key, self._config.max_frames_per_window_per_user),
            (self._doc_rates, doc_key, self._config.max_frames_per_window_per_document),
            (self._tenant_rates, actor.tenant_id, self._config.max_frames_per_window_per_tenant),
        )
        for mapping, key, limit in buckets:
            dq = mapping.get(key)
            if dq is not None:
                while dq and dq[0] <= cutoff:
                    dq.popleft()
                if len(dq) >= limit:
                    raise AwarenessError("rate_limited")

        for mapping, key, _limit in buckets:
            dq = mapping.get(key)
            if dq is None:
                dq = deque()
                mapping[key] = dq
            dq.append(now)

    def _check_participant_quotas_locked(self, actor: AwarenessActor) -> None:
        doc_key = actor.document_key
        room = self._entries.get(doc_key)
        if room is not None and actor.connection_id in room:
            # Updating an already-active connection replaces in place.
            return

        if room is not None and len(room) >= self._config.max_participants_per_document:
            raise AwarenessError("capacity")

        user_doc_count = 0
        if room is not None:
            for entry in room.values():
                if entry.actor.user_id == actor.user_id:
                    user_doc_count += 1
        if user_doc_count >= self._config.max_connections_per_user_per_document:
            raise AwarenessError("capacity")

        user_total = 0
        tenant_total = 0
        for dkey, droom in self._entries.items():
            if dkey.tenant_id != actor.tenant_id:
                continue
            tenant_total += len(droom)
            for entry in droom.values():
                if entry.actor.user_id == actor.user_id:
                    user_total += 1
        if user_total >= self._config.max_participants_per_user:
            raise AwarenessError("capacity")
        if tenant_total >= self._config.max_participants_per_tenant:
            raise AwarenessError("capacity")

    def _purge_user_on_doc_locked(
        self,
        doc_key: DocumentKey,
        user_id: str,
        *,
        session_id: str | None = None,
    ) -> tuple[list[tuple[str, str]], list[str]]:
        removed_entries: list[tuple[str, str]] = []
        removed_conns: list[str] = []
        room = self._entries.get(doc_key)
        if room is not None:
            for conn_id in [
                cid
                for cid, e in room.items()
                if e.actor.user_id == user_id
                and (session_id is None or e.actor.session_id == session_id)
            ]:
                popped = room.pop(conn_id, None)
                if popped is not None:
                    removed_entries.append((conn_id, popped.handle))
                    removed_conns.append(conn_id)
            if not room:
                self._entries.pop(doc_key, None)
        subs = self._subscribers.get(doc_key)
        if subs is not None:
            for conn_id in [
                cid
                for cid, a in subs.items()
                if a.user_id == user_id
                and (session_id is None or a.session_id == session_id)
            ]:
                subs.pop(conn_id, None)
                removed_conns.append(conn_id)
            if not subs:
                self._subscribers.pop(doc_key, None)
        self._prune_inactive_doc_seq_locked((doc_key,))
        return removed_entries, removed_conns

    def _reverify_doc_entries(
        self,
        doc_key: DocumentKey,
        *,
        observed_access_version: int,
    ) -> list[tuple[str, str]]:
        """Re-check active entries on `doc_key` against live authorization.

        Returns list of `(connection_id, handle)` purged due to revocation or
        downgrade to viewer. Raises detached `AwarenessError('unauthorized')` if
        the policy callback raises an ordinary `Exception`; propagates
        `BaseException` intact.
        """
        with self._lock:
            room = self._entries.get(doc_key)
            if not room:
                return []
            candidates = list(room.values())

        evicted: list[tuple[str, str]] = []
        for entry in candidates:
            must_check = (
                self._config.reverify_participants_on_read
                or entry.access_version < observed_access_version
            )
            if not must_check:
                continue
            request = AuthorizationRequest(
                tenant_id=entry.actor.tenant_id,
                workspace_id=entry.actor.workspace_id,
                note_id=entry.actor.note_id,
                epoch=entry.actor.epoch,
                user_id=entry.actor.user_id,
                session_id=entry.actor.session_id,
                connection_id=entry.actor.connection_id,
                action="publish",
            )
            decision: AuthorizationDecision | None = None
            policy_failed = False
            try:
                decision = self._authorizer(request)
            except Exception:
                # Policy backend failure during exposure fails closed for the read.
                policy_failed = True
            if policy_failed:
                raise AwarenessError("unauthorized") from None

            valid_struct = (
                isinstance(decision, AuthorizationDecision)
                and type(decision.allowed) is bool
                and type(decision.can_read) is bool
                and type(decision.can_write) is bool
                and type(decision.session_active) is bool
                and _is_strict_int(decision.access_version)
                and decision.access_version >= 0
                and type(decision.role) is str
                and decision.role in ALLOWED_ROLES
            )
            with self._lock:
                min_ver = self._effective_min_access_version_locked(entry.actor)
            still_authorized = (
                valid_struct
                and decision.allowed
                and decision.session_active
                and decision.can_read
                and decision.access_version >= min_ver
                and self._authorize_publish_decision(decision)
            )
            if not still_authorized:
                # Inactive/revoked session evicts that session only (matching on_logout);
                # confirmed document-level denial evicts every tab of the user.
                document_denied = (
                    valid_struct
                    and decision is not None
                    and decision.session_active is True
                )
                with self._lock:
                    room = self._entries.get(doc_key)
                    if room is not None and entry.actor.connection_id in room:
                        removed_entries, _removed_conns = self._purge_user_on_doc_locked(
                            doc_key,
                            entry.actor.user_id,
                            session_id=None if document_denied else entry.actor.session_id,
                        )
                        evicted.extend(removed_entries)
            else:
                with self._lock:
                    room = self._entries.get(doc_key)
                    if room is not None and entry.actor.connection_id in room:
                        room[entry.actor.connection_id].access_version = decision.access_version
        return evicted

    def _build_fanout(
        self,
        doc_key: DocumentKey,
        payload: dict[str, Any],
        *,
        recipients: tuple[AwarenessActor, ...] | None = None,
        expected_revocation_gen: int | None = None,
    ) -> FanoutResult:
        with self._lock:
            if expected_revocation_gen is not None and self._revocation_gen != expected_revocation_gen:
                return FanoutResult(deliveries=(), evicted_connections=())
            if recipients is None:
                subs = self._subscribers.get(doc_key)
                candidate_list = list(subs.values()) if subs else []
            else:
                candidate_list = list(recipients)

        deliveries: list[FanoutDelivery] = []
        evicted: list[str] = []

        for recipient in candidate_list:
            if recipient.document_key != doc_key:
                evicted.append(recipient.connection_id)
                continue
            try:
                decision = self._evaluate_authorizer(recipient, "read")
            except AwarenessError as err:
                removed = self._evict_subscriber(
                    doc_key, recipient, document_denied=err.document_denied
                )
                for cid in (recipient.connection_id, *removed):
                    if cid not in evicted:
                        evicted.append(cid)
                continue
            if not self._authorize_read_decision(decision):
                removed = self._evict_subscriber(doc_key, recipient, document_denied=True)
                for cid in (recipient.connection_id, *removed):
                    if cid not in evicted:
                        evicted.append(cid)
                continue
            with self._lock:
                if expected_revocation_gen is not None and self._revocation_gen != expected_revocation_gen:
                    return FanoutResult(deliveries=(), evicted_connections=tuple(evicted))
            deliveries.append(
                FanoutDelivery(
                    connection_id=recipient.connection_id,
                    payload=payload,
                )
            )
        return FanoutResult(
            deliveries=tuple(deliveries),
            evicted_connections=tuple(evicted),
        )

    def _evict_subscriber(
        self,
        doc_key: DocumentKey,
        recipient: AwarenessActor,
        *,
        document_denied: bool,
    ) -> list[str]:
        with self._lock:
            _removed_entries, removed_conns = self._purge_user_on_doc_locked(
                doc_key,
                recipient.user_id,
                session_id=None if document_denied else recipient.session_id,
            )
            return removed_conns

    def opt_in(
        self,
        actor: AwarenessActor,
        *,
        consent_granted: bool = True,
        display_name: str | None = None,
    ) -> None:
        """Re-enable awareness presence (default ON) and optionally set display name."""
        self._require_enabled()
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")
        if type(consent_granted) is not bool:
            raise AwarenessError("invalid_message")
        if not consent_granted:
            self.opt_out(actor)
            return
        sanitized_name = (
            _validate_display_name(display_name) if display_name is not None else None
        )

        # Live authorization runs BEFORE preference checks so hidden notes are never discoverable.
        for _attempt in range(2):
            with self._lock:
                gen_before = self._revocation_gen
            decision = self._evaluate_authorizer(actor, "opt_in")
            if not self._authorize_publish_decision(decision):
                with self._lock:
                    self._purge_user_on_doc_locked(actor.document_key, actor.user_id)
                raise AwarenessError("forbidden_viewer")
            with self._lock:
                if self._revocation_gen != gen_before:
                    continue
                existing = self._consents.get(actor.preference_key)
                chosen_name = sanitized_name
                if chosen_name is None and existing is not None:
                    chosen_name = existing.display_name
                if chosen_name is None:
                    chosen_name = actor.display_name
                self._consents[actor.preference_key] = AwarenessPreference(
                    tenant_id=actor.tenant_id,
                    user_id=actor.user_id,
                    opted_in=True,
                    opt_out=False,
                    display_name=chosen_name,
                )
                return
        raise AwarenessError("unauthorized")

    def get_preference(self, actor: AwarenessActor) -> AwarenessPreference:
        """Return the per-user preference (default-ON opt-out model)."""
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")
        with self._lock:
            pref = self._consents.get(actor.preference_key)
            if pref is not None:
                return pref
        return AwarenessPreference(
            tenant_id=actor.tenant_id,
            user_id=actor.user_id,
            opted_in=True,
            opt_out=False,
            display_name=actor.display_name,
        )

    def set_opt_out(self, actor: AwarenessActor, opt_out: bool) -> PurgeResult:
        """Set the per-user opt-out setting (True hides and purges; False re-enables)."""
        if type(opt_out) is not bool:
            raise AwarenessError("invalid_message")
        if opt_out:
            return self.opt_out(actor)
        self.opt_in(actor, consent_granted=True)
        return PurgeResult(purged_handles={}, purged_connections=(), purged_consents=0)

    def opt_out(self, actor: AwarenessActor) -> PurgeResult:
        """Turn off awareness presence and purge all tabs/documents for the user.

        Always succeeds even when awareness is disabled so cleanup cannot fail.
        """
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")
        with self._lock:
            existing = self._consents.get(actor.preference_key)
            display_name = existing.display_name if existing is not None else actor.display_name
            self._consents[actor.preference_key] = AwarenessPreference(
                tenant_id=actor.tenant_id,
                user_id=actor.user_id,
                opted_in=False,
                opt_out=True,
                display_name=display_name,
            )
            return self._purge_matching_locked(
                entry_predicate=lambda e: (
                    e.actor.tenant_id == actor.tenant_id
                    and e.actor.user_id == actor.user_id
                ),
                sub_predicate=lambda a: (
                    a.tenant_id == actor.tenant_id
                    and a.user_id == actor.user_id
                ),
                consent_predicate=lambda _p: False,
            )

    def subscribe(self, actor: AwarenessActor) -> None:
        """Register an editor connection to receive authorized awareness fanout."""
        self._require_enabled()
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")
        for _attempt in range(2):
            with self._lock:
                gen_before = self._revocation_gen
            decision = self._evaluate_authorizer(actor, "read")
            if not self._authorize_read_decision(decision):
                with self._lock:
                    self._purge_user_on_doc_locked(actor.document_key, actor.user_id)
                raise AwarenessError("forbidden_viewer")
            doc_key = actor.document_key
            self._reverify_doc_entries(
                doc_key, observed_access_version=decision.access_version
            )
            with self._lock:
                if self._revocation_gen != gen_before:
                    continue
                subs = self._subscribers.setdefault(doc_key, {})
                if actor.connection_id not in subs and len(subs) >= self._config.max_participants_per_document * 2:
                    raise AwarenessError("capacity")
                subs[actor.connection_id] = actor
                return
        raise AwarenessError("unauthorized")

    def unsubscribe(self, connection_id: str) -> None:
        """Remove a subscriber connection (cleanup always allowed)."""
        cid = _validate_identifier(connection_id)
        with self._lock:
            empty_docs = []
            for doc_key, subs in self._subscribers.items():
                subs.pop(cid, None)
                if not subs:
                    empty_docs.append(doc_key)
            for doc_key in empty_docs:
                self._subscribers.pop(doc_key, None)
            self._prune_inactive_doc_seq_locked(empty_docs)

    def publish(
        self,
        actor: AwarenessActor,
        raw_frame: bytes | bytearray | str | dict[str, Any],
        *,
        display_name: str | None = None,
    ) -> PublishResult:
        """Validate, authorize, rate-limit, record, and fan out an awareness frame."""
        self._require_enabled()
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")
        explicit_display_name = (
            _validate_display_name(display_name) if display_name is not None else None
        )

        # Live authorization runs before preference/frame/quota checks (zero hidden-note discovery).
        for _attempt in range(2):
            with self._lock:
                gen_before = self._revocation_gen
            decision = self._evaluate_authorizer(actor, "publish")
            if not self._authorize_publish_decision(decision):
                with self._lock:
                    self._purge_user_on_doc_locked(actor.document_key, actor.user_id)
                raise AwarenessError("forbidden_viewer")

            with self._lock:
                if self._revocation_gen != gen_before:
                    continue
                pref = self._consents.get(actor.preference_key)
                if pref is not None and pref.opt_out:
                    raise AwarenessError("consent_required")
                break
        else:
            raise AwarenessError("unauthorized")

        frame = validate_awareness_frame(
            raw_frame,
            expected_epoch=actor.epoch,
            max_bytes=self._config.max_frame_bytes,
        )

        doc_key = actor.document_key
        # Purge any revoked/downgraded participants before exposure on publish too.
        self._reverify_doc_entries(doc_key, observed_access_version=decision.access_version)

        now = self._now()
        with self._lock:
            if self._revocation_gen != gen_before:
                raise AwarenessError("unauthorized")
            self._purge_expired_locked(now)
            pref = self._consents.get(actor.preference_key)
            if pref is not None and pref.opt_out:
                raise AwarenessError("consent_required")
            effective_name = explicit_display_name
            if effective_name is None:
                effective_name = frame.display_name
            if effective_name is None and pref is not None:
                effective_name = pref.display_name
            if effective_name is None:
                effective_name = actor.display_name
            self._check_and_record_rate_locked(actor, now)

            if frame.state == "clear":
                room = self._entries.get(doc_key)
                removed_entry = room.pop(actor.connection_id, None) if room is not None else None
                if room is not None and not room:
                    self._entries.pop(doc_key, None)
                if removed_entry is None:
                    seq = self._doc_seq.get(doc_key, 0)
                    return PublishResult(
                        action="noop",
                        handle=None,
                        seq=seq,
                        epoch=actor.epoch,
                        participant=None,
                        fanout=FanoutResult(deliveries=(), evicted_connections=()),
                    )
                seq = self._next_seq_locked(doc_key)
                self._prune_inactive_doc_seq_locked((doc_key,))
                event_payload: dict[str, Any] = {
                    "type": "awareness_event",
                    "version": AWARENESS_SCHEMA_VERSION,
                    "epoch": actor.epoch,
                    "seq": seq,
                    "action": "remove",
                    "handle": removed_entry.handle,
                }
                removed_handle = removed_entry.handle
                result_action: Literal["upsert", "remove", "noop"] = "remove"
                view: ParticipantView | None = None
            else:
                self._check_participant_quotas_locked(actor)
                room = self._entries.setdefault(doc_key, {})
                existing = room.get(actor.connection_id)
                if existing is not None:
                    handle = existing.handle
                    color = existing.color
                else:
                    handle = _generate_opaque_handle()
                    color = _color_for_handle(handle)
                entry = _PresenceEntry(
                    actor=actor,
                    handle=handle,
                    color=color,
                    selection=frame.selection,
                    updated_at=now,
                    expires_at=now + float(self._config.ttl_seconds),
                    access_version=decision.access_version,
                    display_name=effective_name,
                )
                room[actor.connection_id] = entry
                seq = self._next_seq_locked(doc_key)
                view = self._entry_to_view(entry, now)
                event_payload = {
                    "type": "awareness_event",
                    "version": AWARENESS_SCHEMA_VERSION,
                    "epoch": actor.epoch,
                    "seq": seq,
                    "action": "upsert",
                    "participant": view.to_wire(),
                }
                removed_handle = handle
                result_action = "upsert"

        fanout = self._build_fanout(
            doc_key,
            event_payload,
            expected_revocation_gen=gen_before if result_action == "upsert" else None,
        )
        return PublishResult(
            action=result_action,
            handle=removed_handle,
            seq=seq,
            epoch=actor.epoch,
            participant=view,
            fanout=fanout,
        )

    def read_snapshot(self, actor: AwarenessActor) -> dict[str, Any]:
        """Return an authorized, sanitized awareness snapshot for `actor`'s document."""
        self._require_enabled()
        if not isinstance(actor, AwarenessActor):
            raise AwarenessError("invalid_message")

        # Live authorization runs FIRST so unauthorized callers cannot discover hidden notes.
        with self._lock:
            gen_before = self._revocation_gen
        decision = self._evaluate_authorizer(actor, "read")
        doc_key = actor.document_key
        if not self._authorize_read_decision(decision):
            with self._lock:
                self._purge_user_on_doc_locked(doc_key, actor.user_id)
            raise AwarenessError("forbidden_viewer")

        now = self._now()
        with self._lock:
            self._purge_expired_locked(now)

        # Re-verify active participants so revoked/downgraded publishers never leak.
        self._reverify_doc_entries(doc_key, observed_access_version=decision.access_version)

        # Final exposure barrier if any revocation raced during participant re-verification.
        with self._lock:
            raced = self._revocation_gen != gen_before
        if raced:
            final_decision = self._evaluate_authorizer(actor, "read")
            if not self._authorize_read_decision(final_decision):
                with self._lock:
                    self._purge_user_on_doc_locked(doc_key, actor.user_id)
                raise AwarenessError("forbidden_viewer")

        now = self._now()
        with self._lock:
            self._purge_expired_locked(now)
            room = self._entries.get(doc_key)
            participants = (
                [
                    self._entry_to_view(entry, now).to_wire()
                    for entry in sorted(room.values(), key=lambda e: e.handle)
                ]
                if room
                else []
            )
            seq = self._doc_seq.get(doc_key, 0)

        return {
            "type": "awareness_snapshot",
            "version": AWARENESS_SCHEMA_VERSION,
            "epoch": actor.epoch,
            "seq": seq,
            "participants": participants,
        }

    def fanout_snapshot(
        self,
        doc_key: DocumentKey,
        *,
        recipients: tuple[AwarenessActor, ...] | None = None,
    ) -> FanoutResult:
        """Fan out a fresh sanitized snapshot to currently authorized recipients only."""
        self._require_enabled()
        if not isinstance(doc_key, DocumentKey):
            raise AwarenessError("invalid_message")

        now = self._now()
        with self._lock:
            gen_before = self._revocation_gen
            self._purge_expired_locked(now)
            if recipients is None:
                subs = self._subscribers.get(doc_key)
                candidate_list = list(subs.values()) if subs else []
            else:
                candidate_list = list(recipients)

        authorized_recipients: list[AwarenessActor] = []
        evicted: list[str] = []
        max_access_version = 0

        for recipient in candidate_list:
            if recipient.document_key != doc_key:
                evicted.append(recipient.connection_id)
                continue
            try:
                decision = self._evaluate_authorizer(recipient, "read")
            except AwarenessError as err:
                removed = self._evict_subscriber(
                    doc_key, recipient, document_denied=err.document_denied
                )
                for cid in (recipient.connection_id, *removed):
                    if cid not in evicted:
                        evicted.append(cid)
                continue
            if not self._authorize_read_decision(decision):
                removed = self._evict_subscriber(doc_key, recipient, document_denied=True)
                for cid in (recipient.connection_id, *removed):
                    if cid not in evicted:
                        evicted.append(cid)
                continue
            max_access_version = max(max_access_version, decision.access_version)
            authorized_recipients.append(recipient)

        self._reverify_doc_entries(doc_key, observed_access_version=max_access_version)

        if not authorized_recipients:
            return FanoutResult(deliveries=(), evicted_connections=tuple(evicted))

        # Re-check recipients if any revocation occurred mid-fanout.
        with self._lock:
            raced = self._revocation_gen != gen_before
        if raced:
            still_authorized: list[AwarenessActor] = []
            for recipient in authorized_recipients:
                try:
                    decision = self._evaluate_authorizer(recipient, "read")
                except AwarenessError as err:
                    removed = self._evict_subscriber(
                        doc_key, recipient, document_denied=err.document_denied
                    )
                    for cid in (recipient.connection_id, *removed):
                        if cid not in evicted:
                            evicted.append(cid)
                    continue
                if not self._authorize_read_decision(decision):
                    removed = self._evict_subscriber(doc_key, recipient, document_denied=True)
                    for cid in (recipient.connection_id, *removed):
                        if cid not in evicted:
                            evicted.append(cid)
                    continue
                still_authorized.append(recipient)
            authorized_recipients = still_authorized

        now = self._now()
        with self._lock:
            self._purge_expired_locked(now)
            room = self._entries.get(doc_key)
            participants = (
                [
                    self._entry_to_view(entry, now).to_wire()
                    for entry in sorted(room.values(), key=lambda e: e.handle)
                ]
                if room
                else []
            )
            seq = self._doc_seq.get(doc_key, 0)

        snapshot = {
            "type": "awareness_snapshot",
            "version": AWARENESS_SCHEMA_VERSION,
            "epoch": doc_key.epoch,
            "seq": seq,
            "participants": participants,
        }
        deliveries = tuple(
            FanoutDelivery(connection_id=r.connection_id, payload=snapshot)
            for r in authorized_recipients
        )
        return FanoutResult(deliveries=deliveries, evicted_connections=tuple(evicted))

    def purge_expired(self) -> PurgeResult:
        """Immediately purge all expired entries using the monotonic clock."""
        now = self._now()
        with self._lock:
            removed = self._purge_expired_locked(now)
            return PurgeResult(purged_handles=removed, purged_connections=(), purged_consents=0)

    def _purge_matching_locked(
        self,
        *,
        entry_predicate: Callable[[_PresenceEntry], bool],
        sub_predicate: Callable[[AwarenessActor], bool],
        consent_predicate: Callable[[AwarenessPreference], bool],
    ) -> PurgeResult:
        self._revocation_gen += 1
        purged_handles: dict[DocumentKey, tuple[str, ...]] = {}
        purged_conns: set[str] = set()

        empty_entry_docs: list[DocumentKey] = []
        for doc_key, room in self._entries.items():
            matched_conns = [
                conn_id for conn_id, entry in room.items() if entry_predicate(entry)
            ]
            if matched_conns:
                handles = tuple(room.pop(conn_id).handle for conn_id in matched_conns)
                purged_handles[doc_key] = handles
                purged_conns.update(matched_conns)
            if not room:
                empty_entry_docs.append(doc_key)
        for doc_key in empty_entry_docs:
            self._entries.pop(doc_key, None)

        empty_sub_docs: list[DocumentKey] = []
        for doc_key, subs in self._subscribers.items():
            matched_subs = [
                conn_id for conn_id, actor in subs.items() if sub_predicate(actor)
            ]
            for conn_id in matched_subs:
                subs.pop(conn_id, None)
                purged_conns.add(conn_id)
            if not subs:
                empty_sub_docs.append(doc_key)
        for doc_key in empty_sub_docs:
            self._subscribers.pop(doc_key, None)

        matched_consents = [
            ckey for ckey, rec in self._consents.items() if consent_predicate(rec)
        ]
        for ckey in matched_consents:
            self._consents.pop(ckey, None)

        self._prune_inactive_doc_seq_locked(set(empty_entry_docs) | set(empty_sub_docs))

        active_conns = {
            entry.actor.connection_id
            for room in self._entries.values()
            for entry in room.values()
        } | {
            actor.connection_id
            for subs in self._subscribers.values()
            for actor in subs.values()
        }
        active_users = {
            (entry.actor.tenant_id, entry.actor.user_id)
            for room in self._entries.values()
            for entry in room.values()
        } | {
            (actor.tenant_id, actor.user_id)
            for subs in self._subscribers.values()
            for actor in subs.values()
        }
        active_docs = set(self._entries) | set(self._subscribers)
        active_tenants = {doc_key.tenant_id for doc_key in active_docs}
        for conn_id in [k for k in self._conn_rates if k not in active_conns]:
            self._conn_rates.pop(conn_id, None)
        for user_key in [k for k in self._user_rates if k not in active_users]:
            self._user_rates.pop(user_key, None)
        for doc_key in [k for k in self._doc_rates if k not in active_docs]:
            self._doc_rates.pop(doc_key, None)
        for tenant_id in [k for k in self._tenant_rates if k not in active_tenants]:
            self._tenant_rates.pop(tenant_id, None)

        return PurgeResult(
            purged_handles=purged_handles,
            purged_connections=tuple(sorted(purged_conns)),
            purged_consents=len(matched_consents),
        )

    def on_disconnect(self, connection_id: str) -> PurgeResult:
        """Immediately purge presence and subscriptions for one disconnected tab/socket."""
        cid = _validate_identifier(connection_id)
        with self._lock:
            self._conn_rates.pop(cid, None)
            return self._purge_matching_locked(
                entry_predicate=lambda e: e.actor.connection_id == cid,
                sub_predicate=lambda a: a.connection_id == cid,
                consent_predicate=lambda _c: False,
            )

    def on_logout(
        self,
        user_id: str,
        session_id: str,
        *,
        tenant_id: str | None = None,
    ) -> PurgeResult:
        """Immediately purge all tabs/documents for a logged-out session."""
        uid = _validate_identifier(user_id)
        sid = _validate_identifier(session_id)
        tid = _validate_identifier(tenant_id) if tenant_id is not None else None
        with self._lock:
            return self._purge_matching_locked(
                entry_predicate=lambda e: (
                    e.actor.user_id == uid
                    and e.actor.session_id == sid
                    and (tid is None or e.actor.tenant_id == tid)
                ),
                sub_predicate=lambda a: (
                    a.user_id == uid
                    and a.session_id == sid
                    and (tid is None or a.tenant_id == tid)
                ),
                consent_predicate=lambda _c: False,
            )

    def on_password_change(
        self,
        user_id: str,
        *,
        tenant_id: str | None = None,
    ) -> PurgeResult:
        """Immediately purge ALL sessions and multi-tab connections for user."""
        uid = _validate_identifier(user_id)
        tid = _validate_identifier(tenant_id) if tenant_id is not None else None
        with self._lock:
            return self._purge_matching_locked(
                entry_predicate=lambda e: (
                    e.actor.user_id == uid
                    and (tid is None or e.actor.tenant_id == tid)
                ),
                sub_predicate=lambda a: (
                    a.user_id == uid
                    and (tid is None or a.tenant_id == tid)
                ),
                consent_predicate=lambda _c: False,
            )

    def on_access_revoked(
        self,
        *,
        tenant_id: str | None = None,
        workspace_id: str | None = None,
        note_id: str | None = None,
        epoch: str | None = None,
        user_id: str | None = None,
    ) -> PurgeResult:
        """Immediately purge all presence and subscriptions matching scope."""
        if all(v is None for v in (tenant_id, workspace_id, note_id, epoch, user_id)):
            raise ValueError("on_access_revoked requires at least one scope filter")
        tid = _validate_identifier(tenant_id) if tenant_id is not None else None
        wid = _validate_uuid(workspace_id) if workspace_id is not None else None
        nid = _validate_uuid(note_id) if note_id is not None else None
        ep = _validate_uuid(epoch) if epoch is not None else None
        uid = _validate_identifier(user_id) if user_id is not None else None

        def match_actor(a: AwarenessActor) -> bool:
            return (
                (tid is None or a.tenant_id == tid)
                and (wid is None or a.workspace_id == wid)
                and (nid is None or a.note_id == nid)
                and (ep is None or a.epoch == ep)
                and (uid is None or a.user_id == uid)
            )

        with self._lock:
            result = self._purge_matching_locked(
                entry_predicate=lambda e: match_actor(e.actor),
                sub_predicate=match_actor,
                consent_predicate=lambda _p: False,
            )
            matching_seq_docs = [
                dkey
                for dkey in self._doc_seq
                if (tid is None or dkey.tenant_id == tid)
                and (wid is None or dkey.workspace_id == wid)
                and (nid is None or dkey.note_id == nid)
                and (ep is None or dkey.epoch == ep)
            ]
            self._prune_inactive_doc_seq_locked(matching_seq_docs)
            return result

    def on_epoch_changed(
        self,
        tenant_id: str,
        workspace_id: str,
        note_id: str,
        *,
        old_epoch: str | None = None,
    ) -> PurgeResult:
        """Immediately purge awareness state bound to a superseded document epoch."""
        tid = _validate_identifier(tenant_id)
        wid = _validate_uuid(workspace_id)
        nid = _validate_uuid(note_id)
        ep = _validate_uuid(old_epoch) if old_epoch is not None else None
        with self._lock:
            result = self.on_access_revoked(
                tenant_id=tid,
                workspace_id=wid,
                note_id=nid,
                epoch=ep,
            )
            for dkey in [
                k
                for k in self._doc_seq
                if k.tenant_id == tid
                and k.workspace_id == wid
                and k.note_id == nid
                and (ep is None or k.epoch == ep)
            ]:
                self._doc_seq.pop(dkey, None)
            for dkey in [
                k
                for k in self._doc_rates
                if k.tenant_id == tid
                and k.workspace_id == wid
                and k.note_id == nid
                and (ep is None or k.epoch == ep)
            ]:
                self._doc_rates.pop(dkey, None)
            return result

    def on_access_version_bump(
        self,
        new_version: int,
        *,
        tenant_id: str | None = None,
        workspace_id: str | None = None,
        note_id: str | None = None,
        user_id: str | None = None,
        reauthorize: bool = False,
    ) -> PurgeResult:
        """Respond to a monotonic `access_version` bump.

        Updates monotonic version floors so stale decisions cannot re-enter.
        When `reauthorize=False` (default, fail-closed), immediately purges all
        in-scope entries/subscriptions/consents older than `new_version`.
        When `reauthorize=True`, re-evaluates in-scope entries and subscriptions
        against the live authorizer and purges any revoked or downgraded ones.
        """
        if not _is_strict_int(new_version) or new_version < 0:
            raise ValueError("new_version must be a non-negative strict int")
        if type(reauthorize) is not bool:
            raise ValueError("reauthorize must be a strict bool")

        tid = _validate_identifier(tenant_id) if tenant_id is not None else None
        wid = _validate_uuid(workspace_id) if workspace_id is not None else None
        nid = _validate_uuid(note_id) if note_id is not None else None
        uid = _validate_identifier(user_id) if user_id is not None else None

        with self._lock:
            if tid is None and wid is None and nid is None and uid is None:
                self._global_min_access_version = max(self._global_min_access_version, new_version)
                # Prune scoped floors now subsumed by the global monotonic floor.
                gver = self._global_min_access_version
                for floor_map in (
                    self._tenant_min_access_version,
                    self._workspace_min_access_version,
                    self._note_min_access_version,
                    self._user_min_access_version,
                ):
                    for k in [key for key, ver in floor_map.items() if ver <= gver]:
                        floor_map.pop(k, None)
            elif uid is not None:
                key_u = (tid, uid)
                self._user_min_access_version[key_u] = max(self._user_min_access_version.get(key_u, 0), new_version)
            elif nid is not None:
                key_n = (tid, wid, nid)
                self._note_min_access_version[key_n] = max(self._note_min_access_version.get(key_n, 0), new_version)
            elif wid is not None:
                key_w = (tid, wid)
                self._workspace_min_access_version[key_w] = max(self._workspace_min_access_version.get(key_w, 0), new_version)
            elif tid is not None:
                self._tenant_min_access_version[tid] = max(self._tenant_min_access_version.get(tid, 0), new_version)

            def in_scope_actor(a: AwarenessActor) -> bool:
                return (
                    (tid is None or a.tenant_id == tid)
                    and (wid is None or a.workspace_id == wid)
                    and (nid is None or a.note_id == nid)
                    and (uid is None or a.user_id == uid)
                )

            if not reauthorize:
                return self._purge_matching_locked(
                    entry_predicate=lambda e: in_scope_actor(e.actor) and e.access_version < new_version,
                    sub_predicate=in_scope_actor,
                    consent_predicate=lambda _p: False,
                )

            candidates_entries = [
                (doc_key, entry)
                for doc_key, room in self._entries.items()
                for entry in room.values()
                if in_scope_actor(entry.actor) and entry.access_version < new_version
            ]
            candidates_subs = [
                (doc_key, actor)
                for doc_key, subs in self._subscribers.items()
                for actor in subs.values()
                if in_scope_actor(actor)
            ]

        evict_entries: set[tuple[DocumentKey, str]] = set()
        updated_versions: dict[tuple[DocumentKey, str], int] = {}

        for doc_key, entry in candidates_entries:
            try:
                decision = self._evaluate_authorizer(entry.actor, "publish")
                ok = self._authorize_publish_decision(decision) and decision.access_version >= new_version
            except AwarenessError:
                ok = False
                decision = None
            if not ok or decision is None:
                evict_entries.add((doc_key, entry.actor.connection_id))
            else:
                updated_versions[(doc_key, entry.actor.connection_id)] = decision.access_version

        evict_subs: set[tuple[DocumentKey, str]] = set()
        for doc_key, actor in candidates_subs:
            try:
                decision = self._evaluate_authorizer(actor, "read")
                ok = self._authorize_read_decision(decision) and decision.access_version >= new_version
            except AwarenessError:
                ok = False
            if not ok:
                evict_subs.add((doc_key, actor.connection_id))

        with self._lock:
            self._revocation_gen += 1
            purged_handles: dict[DocumentKey, list[str]] = {}
            purged_conns: set[str] = set()
            for (doc_key, conn_id), ver in updated_versions.items():
                room = self._entries.get(doc_key)
                if room is not None and conn_id in room:
                    room[conn_id].access_version = ver
            for doc_key, conn_id in evict_entries:
                room = self._entries.get(doc_key)
                if room is not None and conn_id in room:
                    purged_handles.setdefault(doc_key, []).append(room.pop(conn_id).handle)
                    purged_conns.add(conn_id)
                    if not room:
                        self._entries.pop(doc_key, None)
            for doc_key, conn_id in evict_subs:
                subs = self._subscribers.get(doc_key)
                if subs is not None and conn_id in subs:
                    subs.pop(conn_id, None)
                    purged_conns.add(conn_id)
                    if not subs:
                        self._subscribers.pop(doc_key, None)
            touched_docs = {d for d, _ in evict_entries} | {d for d, _ in evict_subs}
            self._prune_inactive_doc_seq_locked(touched_docs)
            return PurgeResult(
                purged_handles={k: tuple(v) for k, v in purged_handles.items()},
                purged_connections=tuple(sorted(purged_conns)),
                purged_consents=0,
            )

    def purge_all(self) -> PurgeResult:
        """Clear all in-memory awareness state."""
        with self._lock:
            self._doc_seq.clear()
            self._conn_rates.clear()
            self._user_rates.clear()
            self._doc_rates.clear()
            self._tenant_rates.clear()
            self._tenant_min_access_version.clear()
            self._workspace_min_access_version.clear()
            self._note_min_access_version.clear()
            self._user_min_access_version.clear()
            return self._purge_matching_locked(
                entry_predicate=lambda _e: True,
                sub_predicate=lambda _a: True,
                consent_predicate=lambda _c: True,
            )

    def active_count(self, doc_key: DocumentKey | None = None) -> int:
        """Return count of non-expired active presence entries (internal telemetry)."""
        now = self._now()
        with self._lock:
            self._purge_expired_locked(now)
            if doc_key is not None:
                return len(self._entries.get(doc_key, ()))
            return sum(len(room) for room in self._entries.values())
