"""Default-OFF WebSocket runtime gate and server wiring for ephemeral awareness.

Tracking: Graphstead issue #46 (parent C2 #25).

This adapter exposes ``/api/notes/{note_id}/awareness/ws`` while preserving the
default-OFF deployment gate, editor-only visibility, default-ON opt-out, live
authorization, and zero-persistence guarantees of
``app/collaboration_awareness.py``.

Close/error contract (all reasons are detached and fixed codes only):
- Deployment flag off (default): close code ``4403`` before accepting the
  socket. No state is registered and no awareness frame is sent.
- Wrong Origin/Host, missing ``graphstead-awareness-v1`` subprotocol, missing,
  duplicate, or extra workspace selectors, malformed note id, invalid/revoked
  session, viewer, unauthorized, cross-workspace note, or missing note: close
  code ``1008`` before accepting. These cases are indistinguishable to the
  client and never reveal note existence. Exactly one canonical lowercase UUID
  workspace selector is required via ``?workspace=<uuid>`` or the
  ``X-Workspace-Id`` header.
- Opted-out user (``user_awareness_preferences.opt_out=True``): the socket may
  stay connected but never subscribes, never publishes, and receives/fans out
  no awareness frames. Presence and subscriptions for the user are purged
  across tabs/documents; re-enabling restores valid sibling sessions.
- Invalid/oversized/unknown awareness frames: a sanitized ``{"type":"error",
  "code":...}`` frame followed by close code ``1008``.
- Live permission downgrade or revocation: sanitized error then close ``1008``.

Live database/authorization reads never acquire ``POLICY_LOCK`` and run
synchronously in worker threads (never on the asyncio event loop). No
persistent database write occurs on the WebSocket path; only the existing
read-only preference lookup is consulted, and live state stays in memory.

The RFC requires a shared per-frame POLICY_LOCK gate. This default-OFF
adapter instead rechecks live policy in a worker after acquiring the send
lock, then checks subscription and participant handles under the in-memory
registry lock immediately before writing. Reconcile this discrepancy in
docs/collaboration-awareness-rfc.md before deployment enablement.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
import hashlib
import secrets
from typing import Callable
from uuid import NAMESPACE_URL, UUID, uuid5

from anyio import CancelScope
from fastapi import WebSocket, WebSocketDisconnect

from . import awareness_api
from .access import AccessScope
from .collaboration_awareness import (
    AWARENESS_PROTOCOL,
    VALID_ERROR_CODES,
    AwarenessActor,
    AwarenessConfig,
    AwarenessError,
    AuthorizationDecision,
    AuthorizationRequest,
    EphemeralAwarenessRegistry,
    PurgeResult,
)
from .collaboration_store import db
from .domain.access import Principal

TENANT_ID = "graphstead"
CLOSE_POLICY_VIOLATION = 1008
CLOSE_AWARENESS_DISABLED = 4403
CLOSE_INTERNAL_ERROR = 1011
REVALIDATE_INTERVAL_SECONDS = 1.0
SEND_TIMEOUT_SECONDS = 2.0
MAX_COOKIE_CHARS = 256


def deployment_enabled() -> bool:
    """Read the same default-OFF flag as settings GET and PUT on every check."""
    return awareness_api.deployment_enabled()


def _enabled_flag(callback: Callable[[], bool]) -> bool:
    try:
        return callback() is True
    except Exception:
        return False


def _canonical_uuid(value: object) -> str | None:
    if type(value) is not str:
        return None
    try:
        canonical = str(UUID(value))
    except (ValueError, AttributeError):
        return None
    return canonical if value == canonical else None


def _workspace_selector(query_params, headers) -> str | None:
    """Return one canonical workspace UUID from a query or header selector."""
    query_items = list(query_params.multi_items())
    header_values = headers.getlist("x-workspace-id")
    if len(header_values) > 1:
        return None
    header = header_values[0] if header_values else None
    if query_items and header is not None:
        return None
    if query_items:
        if len(query_items) != 1 or query_items[0][0] != "workspace":
            return None
        return _canonical_uuid(query_items[0][1])
    if header is None:
        return None
    return _canonical_uuid(header)


@dataclass(frozen=True)
class ConnectionIdentity:
    """Sanitized live connection identity (no email, token, or IP fields)."""

    user_id: str
    workspace_id: str
    note_id: str
    epoch: str
    session_id: str
    opt_out: bool = False


class LiveAwarenessGate:
    """Read-only live authorization/opt-out lookup for the awareness transport.

    Uses ordinary read queries only: it never opens a mutation transaction and
    never acquires POLICY_LOCK. Synchronous callers invoke these methods from a
    worker thread so the event loop is never blocked.
    """

    def _scope(self, user_id: str, workspace_id: str, session_id: str) -> AccessScope:
        return AccessScope(
            Principal(user_id, workspace_id),
            state={"auth_session": session_id},
        )

    def _note_in_workspace(self, c, note_id: str, workspace_id: str) -> bool:
        row = c.execute(
            "SELECT 1 FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted",
            (note_id, workspace_id),
        ).fetchone()
        return bool(row)

    def _role(self, c, scope: AccessScope, note_id: str) -> str:
        read_ids = scope.ids(c, "read")
        write_ids = scope.ids(c, "write")
        if note_id in write_ids and note_id in read_ids:
            return "editor"
        if note_id in read_ids:
            return "viewer"
        return "none"

    def _opt_out(self, c, user_id: str) -> bool:
        row = c.execute(
            "SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s",
            (user_id,),
        ).fetchone()
        return bool(row["opt_out"]) if row else False

    def _epoch(self, c, note_id: str) -> str:
        row = c.execute(
            "SELECT epoch FROM collaboration_documents WHERE note_id=%s",
            (note_id,),
        ).fetchone()
        if row:
            return str(row["epoch"])
        return str(uuid5(NAMESPACE_URL, f"graphstead-awareness:{note_id}"))

    def _session_active(self, c, user_id: str, session_id: str) -> bool:
        row = c.execute(
            '''SELECT 1 FROM sessions s JOIN app_users u ON u.id=s.user_id
              WHERE s.token=%s AND s.user_id=%s
                AND s.expires>clock_timestamp() AND NOT u.disabled''',
            (session_id, user_id),
        ).fetchone()
        return bool(row)

    def resolve(
        self,
        cookie: str,
        workspace_selector: str | None,
        note_id: str,
    ) -> ConnectionIdentity | None:
        if type(cookie) is not str or not cookie or len(cookie) > MAX_COOKIE_CHARS:
            return None
        workspace_id = _canonical_uuid(workspace_selector)
        if workspace_id is None:
            return None
        session_id = hashlib.sha256(cookie.encode()).hexdigest()
        with db() as c:
            row = c.execute(
                '''SELECT s.user_id FROM sessions s JOIN app_users u ON u.id=s.user_id
                  WHERE s.token=%s AND s.expires>clock_timestamp() AND NOT u.disabled''',
                (session_id,),
            ).fetchone()
            if not row:
                return None
            user_id = str(row["user_id"])
            if not self._note_in_workspace(c, note_id, workspace_id):
                return None
            scope = self._scope(user_id, workspace_id, session_id)
            if self._role(c, scope, note_id) != "editor":
                return None
            return ConnectionIdentity(
                user_id=user_id,
                workspace_id=workspace_id,
                note_id=note_id,
                epoch=self._epoch(c, note_id),
                session_id=session_id,
                opt_out=self._opt_out(c, user_id),
            )

    def check_connection(
        self,
        identity: ConnectionIdentity,
    ) -> ConnectionIdentity | None:
        if not isinstance(identity, ConnectionIdentity):
            return None
        workspace_id = _canonical_uuid(identity.workspace_id)
        if workspace_id is None:
            return None
        with db() as c:
            if not self._session_active(c, identity.user_id, identity.session_id):
                return None
            if not self._note_in_workspace(c, identity.note_id, workspace_id):
                return None
            scope = self._scope(identity.user_id, workspace_id, identity.session_id)
            if self._role(c, scope, identity.note_id) != "editor":
                return None
            return ConnectionIdentity(
                user_id=identity.user_id,
                workspace_id=workspace_id,
                note_id=identity.note_id,
                epoch=self._epoch(c, identity.note_id),
                session_id=identity.session_id,
                opt_out=self._opt_out(c, identity.user_id),
            )

    def authorize(self, request: AuthorizationRequest) -> AuthorizationDecision:
        if not isinstance(request, AuthorizationRequest):
            return AuthorizationDecision(allowed=False)
        workspace_id = _canonical_uuid(request.workspace_id)
        if workspace_id is None:
            return AuthorizationDecision(allowed=False)
        with db() as c:
            if not self._session_active(c, request.user_id, request.session_id):
                return AuthorizationDecision(allowed=False, session_active=False)
            if not self._note_in_workspace(c, request.note_id, workspace_id):
                return AuthorizationDecision(allowed=False, session_active=True)
            scope = self._scope(request.user_id, workspace_id, request.session_id)
            role = self._role(c, scope, request.note_id)
            if role == "none":
                return AuthorizationDecision(allowed=False, session_active=True)
            if role == "viewer":
                return AuthorizationDecision(
                    allowed=True,
                    can_read=True,
                    can_write=False,
                    role="viewer",
                    session_active=True,
                    access_version=0,
                )
            if self._opt_out(c, request.user_id):
                return AuthorizationDecision(
                    allowed=False,
                    can_read=True,
                    can_write=True,
                    role="editor",
                    session_active=True,
                    access_version=0,
                )
            if self._epoch(c, request.note_id) != request.epoch:
                return AuthorizationDecision(
                    allowed=False,
                    can_read=True,
                    can_write=True,
                    role="editor",
                    session_active=True,
                    access_version=0,
                )
            return AuthorizationDecision(
                allowed=True,
                can_read=True,
                can_write=True,
                role="editor",
                session_active=True,
                access_version=0,
            )


class _ObservedConsents(dict):
    """Notify when the settings API directly clears an existing opt-out."""

    def __init__(self, on_re_enabled: Callable[[str], None]) -> None:
        super().__init__()
        self._on_re_enabled = on_re_enabled

    def __setitem__(self, key, value) -> None:
        previous = self.get(key)
        super().__setitem__(key, value)
        if (
            previous is not None
            and getattr(previous, "opt_out", False)
            and not getattr(value, "opt_out", False)
        ):
            try:
                self._on_re_enabled(key[1])
            except Exception:
                pass


class ObservableAwarenessRegistry(EphemeralAwarenessRegistry):
    """Ephemeral registry that publishes committed purge/re-enable outcomes."""

    def __init__(self, gate, deployment: Callable[[], bool]) -> None:
        super().__init__(_gated_authorizer(gate, deployment))
        self._deployment = deployment
        self._purge_listeners: list[Callable[[PurgeResult], None]] = []
        self._re_enabled_listeners: list[Callable[[str], None]] = []
        self._consents = _ObservedConsents(self._emit_re_enabled)

    @property
    def enabled(self) -> bool:
        return _enabled_flag(self._deployment)

    @property
    def config(self) -> AwarenessConfig:
        # Report the live gate without mutating the frozen registry limits.
        return replace(super().config, enabled=self.enabled)

    def _require_enabled(self) -> None:
        if not self.enabled:
            raise AwarenessError("awareness_disabled")

    def add_purge_listener(self, listener: Callable[[PurgeResult], None]) -> None:
        self._purge_listeners.append(listener)

    def add_re_enabled_listener(self, listener: Callable[[str], None]) -> None:
        self._re_enabled_listeners.append(listener)

    def _emit_purge(self, result: PurgeResult) -> None:
        for listener in tuple(self._purge_listeners):
            try:
                listener(result)
            except Exception:
                pass

    def _emit_re_enabled(self, user_id: str) -> None:
        for listener in tuple(self._re_enabled_listeners):
            try:
                listener(user_id)
            except Exception:
                pass

    def opt_out(self, actor: AwarenessActor) -> PurgeResult:
        result = super().opt_out(actor)
        self._emit_purge(result)
        return result


async def _blocking(function, *args):
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A read query started before disconnect should settle before teardown;
        # Python worker threads cannot be interrupted by task cancellation.
        try:
            with CancelScope(shield=True):
                await task
        finally:
            raise


@dataclass
class _DocGate:
    lock: asyncio.Lock
    refs: int = 0


@dataclass
class _Connection:
    connection_id: str
    actor: AwarenessActor
    identity: ConnectionIdentity
    socket: WebSocket
    send_lock: asyncio.Lock
    registry_lock: asyncio.Lock
    wake: asyncio.Event
    subscribed: bool = False
    opt_out: bool = False
    closing: bool = False
    closed: bool = False
    subscription_epoch: int = 0
    last_seq: int = -1


def _close_for_status(status: str) -> tuple[int, str | None] | None:
    if status == "disabled":
        return CLOSE_AWARENESS_DISABLED, None
    if status == "epoch_changed":
        return CLOSE_POLICY_VIOLATION, "epoch_changed"
    if status in ("denied", "forbidden_viewer"):
        return CLOSE_POLICY_VIOLATION, "unauthorized"
    return None


class AwarenessWebSocketRuntime:
    """In-memory socket index + live gate around one awareness registry."""

    def __init__(
        self,
        registry: EphemeralAwarenessRegistry,
        gate,
        deployment: Callable[[], bool],
        *,
        revalidate_seconds: float = REVALIDATE_INTERVAL_SECONDS,
        send_timeout: float = SEND_TIMEOUT_SECONDS,
    ) -> None:
        self.registry = registry
        self.gate = gate
        self.deployment = deployment
        self.revalidate_seconds = revalidate_seconds
        self.send_timeout = send_timeout
        self.connections: dict[str, _Connection] = {}
        self._doc_gates: dict = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._tasks: set[asyncio.Task] = set()
        self._registry_notifies = callable(
            getattr(registry, "add_purge_listener", None)
        )
        if self._registry_notifies:
            registry.add_purge_listener(self.schedule_purge)
            add_re_enabled = getattr(registry, "add_re_enabled_listener", None)
            if callable(add_re_enabled):
                add_re_enabled(self.schedule_re_enabled)

    def _bind_loop(self) -> None:
        loop = asyncio.get_running_loop()
        if self._loop is None:
            self._loop = loop

    def _schedule_factory(self, factory: Callable[[], object]) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return

        def create() -> None:
            if loop.is_closed():
                return
            task = loop.create_task(factory())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            create()
        else:
            try:
                loop.call_soon_threadsafe(create)
            except RuntimeError:
                pass

    def schedule_purge(self, result: PurgeResult) -> None:
        if not isinstance(result, PurgeResult):
            return
        if not result.purged_handles and not result.purged_connections:
            return
        self._schedule_factory(lambda: self.reconcile_purge(result))

    def schedule_re_enabled(self, user_id: str) -> None:
        if type(user_id) is not str or not user_id:
            return
        self._schedule_factory(lambda: self.reconcile_user(user_id))

    def is_enabled(self) -> bool:
        return _enabled_flag(self.deployment)

    @asynccontextmanager
    async def _doc_section(self, doc_key):
        gate = self._doc_gates.get(doc_key)
        if gate is None:
            gate = _DocGate(asyncio.Lock())
            self._doc_gates[doc_key] = gate
        gate.refs += 1
        try:
            async with gate.lock:
                yield gate
        finally:
            gate.refs -= 1
            if gate.refs == 0 and self._doc_gates.get(doc_key) is gate:
                self._doc_gates.pop(doc_key, None)

    async def resolve(
        self,
        cookie: str,
        workspace_selector: str | None,
        note_id: str,
    ) -> ConnectionIdentity | None:
        if not self.is_enabled():
            return None
        try:
            identity = await _blocking(
                self.gate.resolve, cookie, workspace_selector, note_id
            )
        except Exception:
            return None
        return identity if isinstance(identity, ConnectionIdentity) else None

    async def _send_control(self, record: _Connection, payload: dict) -> bool:
        try:
            async with asyncio.timeout(self.send_timeout):
                async with record.send_lock:
                    await record.socket.send_json(payload)
            return True
        except Exception:
            return False

    async def send_error(self, record: _Connection, code: str) -> None:
        safe_code = code if code in VALID_ERROR_CODES else "unauthorized"
        await self._send_control(record, {"type": "error", "code": safe_code})

    async def _cleanup_record(self, record: _Connection) -> None:
        while True:
            try:
                async with record.registry_lock:
                    try:
                        await _blocking(self.registry.on_disconnect, record.connection_id)
                    except asyncio.CancelledError:
                        pass
                    except Exception:
                        pass
                    return
            except asyncio.CancelledError:
                continue

    async def terminate(
        self,
        connection_id: str,
        *,
        close_code: int | None = None,
        error_code: str | None = None,
    ) -> None:
        record = self.connections.pop(connection_id, None)
        if record is None:
            return
        record.closing = True
        record.subscribed = False
        # ASGI cancellation can recur at every await, including lock acquisition.
        with CancelScope(shield=True):
            await self._cleanup_record(record)
        if error_code is not None:
            safe_code = error_code if error_code in VALID_ERROR_CODES else "unauthorized"
            await self._send_control(record, {"type": "error", "code": safe_code})
        if close_code is not None:
            try:
                async with asyncio.timeout(self.send_timeout):
                    async with record.send_lock:
                        await record.socket.close(code=close_code)
            except Exception:
                pass
        record.closed = True
        record.wake.set()

    def _opt_in_if_needed(self, actor: AwarenessActor) -> None:
        if self.registry.get_preference(actor).opt_out:
            self.registry.opt_in(actor, consent_granted=True)

    async def _registry_opt_out(self, actor: AwarenessActor) -> None:
        try:
            result = await _blocking(self.registry.opt_out, actor)
        except Exception:
            return
        if not self._registry_notifies:
            self.schedule_purge(result)

    async def _opt_in_reconcile(self, actor: AwarenessActor) -> str:
        try:
            await _blocking(self._opt_in_if_needed, actor)
            return "ok"
        except AwarenessError as err:
            if err.code == "awareness_disabled":
                return "disabled"
            if err.code == "forbidden_viewer":
                return "forbidden_viewer"
            return "denied"
        except Exception:
            return "denied"

    async def _final_boundary_ok(self, record, publisher, doc_key) -> bool:
        try:
            ok = await _blocking(
                self._validate_boundary_sync, record, publisher, doc_key
            )
        except Exception:
            return False
        return ok is True

    def _validate_boundary_sync(self, record, publisher, doc_key) -> bool:
        if not self.is_enabled():
            return False
        if record.closing or record.closed:
            return False
        if record.actor.document_key != doc_key:
            return False
        records = (record,)
        if publisher is not None:
            if publisher.closing or publisher.closed:
                return False
            if publisher.actor.document_key != doc_key:
                return False
            records = (record,) if publisher is record else (publisher, record)
        for candidate in records:
            identity = self.gate.check_connection(candidate.identity)
            if not isinstance(identity, ConnectionIdentity) or identity.opt_out:
                return False
            if (
                identity.user_id != candidate.actor.user_id
                or identity.workspace_id != candidate.actor.workspace_id
                or identity.note_id != candidate.actor.note_id
                or identity.epoch != candidate.actor.epoch
                or identity.session_id != candidate.actor.session_id
            ):
                return False
        return True

    def _record_active(self, record: _Connection) -> bool:
        return (
            not record.closing
            and not record.closed
            and self.connections.get(record.connection_id) is record
        )

    def _current_frame(
        self,
        record: _Connection,
        payload: dict,
        publisher: _Connection | None,
        doc_key,
        subscription_epoch: int,
    ) -> dict | None:
        if (
            not self.is_enabled()
            or not self._record_active(record)
            or not record.subscribed
            or record.subscription_epoch != subscription_epoch
            or record.actor.document_key != doc_key
            or payload["seq"] < record.last_seq
            or (publisher is not None and not self._record_active(publisher))
        ):
            return None

        # The document gate serializes publishes and joins, but settings and
        # disconnects can remove entries without advancing the room sequence.
        # A new opt-in cannot resurrect the opaque handles in a queued frame.
        with self.registry._lock:
            subscribers = self.registry._subscribers.get(doc_key, {})
            if subscribers.get(record.connection_id) is not record.actor:
                return None
            if payload["seq"] != self.registry._doc_seq.get(doc_key, 0):
                return None
            room = self.registry._entries.get(doc_key, {})
            now = self.registry._now()
            if publisher is None:
                live = {e.handle for e in room.values() if e.expires_at > now}
                participants = [p for p in payload["participants"] if p["handle"] in live]
                return {**payload, "participants": participants}
            if payload["action"] == "upsert":
                entry = room.get(publisher.connection_id)
                if (
                    entry is None
                    or entry.expires_at <= now
                    or entry.handle != payload["participant"]["handle"]
                ):
                    return None
            return payload

    async def _send_frame(
        self,
        record: _Connection,
        payload: dict,
        *,
        publisher: _Connection | None,
        doc_key,
    ) -> str:
        subscription_epoch = record.subscription_epoch
        try:
            async with asyncio.timeout(self.send_timeout):
                async with record.send_lock:
                    if not await self._final_boundary_ok(record, publisher, doc_key):
                        return "stale"
                    frame = self._current_frame(
                        record, payload, publisher, doc_key, subscription_epoch
                    )
                    if frame is None:
                        return "stale"
                    await record.socket.send_json(frame)
                    record.last_seq = frame["seq"]
                    return "ok"
        except Exception:
            return "failed"

    async def _revalidate_locked(self, record: _Connection) -> str:
        if not self._record_active(record):
            return "denied"
        if not self.is_enabled():
            return "disabled"
        try:
            identity = await _blocking(self.gate.check_connection, record.identity)
        except Exception:
            identity = None
        if not self._record_active(record):
            return "denied"
        if not isinstance(identity, ConnectionIdentity):
            return "denied"
        if identity.epoch != record.actor.epoch:
            return "epoch_changed"
        record.identity = identity
        actor = record.actor
        if identity.opt_out:
            was_subscribed = record.subscribed
            record.subscribed = False
            was_opted_out = record.opt_out
            record.opt_out = True
            if was_subscribed:
                try:
                    await _blocking(self.registry.on_disconnect, record.connection_id)
                except Exception:
                    pass
            if not was_opted_out:
                pref = self.registry.get_preference(actor)
                if not pref.opt_out:
                    await self._registry_opt_out(actor)
            return "opted_out"
        if record.opt_out:
            record.opt_out = False
            status = await self._opt_in_reconcile(actor)
            if status != "ok":
                return status
        else:
            pref = self.registry.get_preference(actor)
            if pref.opt_out:
                status = await self._opt_in_reconcile(actor)
                if status != "ok":
                    return status
        if not record.subscribed:
            if not self._record_active(record):
                return "denied"
            try:
                await _blocking(self.registry.subscribe, actor)
                snapshot = await _blocking(self.registry.read_snapshot, actor)
            except AwarenessError as err:
                if err.code == "awareness_disabled":
                    return "disabled"
                if err.code == "forbidden_viewer":
                    return "forbidden_viewer"
                if err.code == "consent_required":
                    record.opt_out = True
                    record.subscribed = False
                    return "opted_out"
                return "denied"
            except Exception:
                return "denied"
            if not self._record_active(record):
                record.subscribed = False
                return "denied"
            record.subscription_epoch += 1
            record.last_seq = -1
            record.subscribed = True
            sent = await self._send_frame(
                record, snapshot, publisher=None, doc_key=actor.document_key
            )
            if sent != "ok":
                record.subscribed = False
                return "denied"
        return "ok"

    async def revalidate(self, record: _Connection) -> str:
        if not self._record_active(record):
            return "denied"
        if not self.is_enabled():
            return "disabled"
        doc_key = record.actor.document_key
        async with self._doc_section(doc_key):
            async with record.registry_lock:
                return await self._revalidate_locked(record)

    async def _deliver_locked(self, fanout, *, publisher, doc_key) -> None:
        for delivery in fanout.deliveries:
            record = self.connections.get(delivery.connection_id)
            if record is None or not record.subscribed:
                continue
            status = await self._send_frame(
                record,
                delivery.payload,
                publisher=publisher,
                doc_key=doc_key,
            )
            if status == "failed":
                await self.terminate(record.connection_id, close_code=CLOSE_INTERNAL_ERROR)
        for connection_id in fanout.evicted_connections:
            await self._handle_evicted(connection_id)

    async def _handle_evicted(self, connection_id: str) -> None:
        record = self.connections.get(connection_id)
        if record is None or not self._record_active(record):
            return
        record.subscribed = False
        if not self.is_enabled():
            await self.terminate(connection_id, close_code=CLOSE_AWARENESS_DISABLED)
            return
        try:
            identity = await _blocking(self.gate.check_connection, record.identity)
        except Exception:
            identity = None
        if not isinstance(identity, ConnectionIdentity):
            await self.terminate(
                connection_id,
                close_code=CLOSE_POLICY_VIOLATION,
                error_code="unauthorized",
            )
            return
        if identity.epoch != record.actor.epoch:
            await self.terminate(
                connection_id,
                close_code=CLOSE_POLICY_VIOLATION,
                error_code="epoch_changed",
            )
            return
        record.identity = identity
        if identity.opt_out:
            if not record.opt_out:
                record.opt_out = True
                if not self.registry.get_preference(record.actor).opt_out:
                    await self._registry_opt_out(record.actor)
            return
        if record.opt_out:
            return

    async def _refresh_document(self, doc_key) -> None:
        if not self.is_enabled():
            return
        async with self._doc_section(doc_key):
            try:
                fanout = await _blocking(self.registry.fanout_snapshot, doc_key)
            except Exception:
                return
            await self._deliver_locked(fanout, publisher=None, doc_key=doc_key)

    async def reconcile_purge(self, result: PurgeResult) -> None:
        if not isinstance(result, PurgeResult):
            return
        affected: list[_Connection] = []
        for connection_id in result.purged_connections:
            record = self.connections.get(connection_id)
            if record is not None:
                record.subscribed = False
                affected.append(record)
        for doc_key in result.purged_handles:
            await self._refresh_document(doc_key)
        for record in affected:
            if self.connections.get(record.connection_id) is not record:
                continue
            status = await self.revalidate(record)
            close = _close_for_status(status)
            if close is not None:
                await self.terminate(
                    record.connection_id,
                    close_code=close[0],
                    error_code=close[1],
                )

    async def reconcile_user(self, user_id: str) -> None:
        records = [
            record
            for record in tuple(self.connections.values())
            if record.actor.user_id == user_id
        ]
        for record in records:
            if self.connections.get(record.connection_id) is not record:
                continue
            status = await self.revalidate(record)
            close = _close_for_status(status)
            if close is not None:
                await self.terminate(
                    record.connection_id,
                    close_code=close[0],
                    error_code=close[1],
                )

    async def handle_frame(
        self,
        record: _Connection,
        raw_text: str,
    ) -> tuple[str, str | None]:
        """Validate and publish one inbound frame (single authoritative decode)."""
        doc_key = record.actor.document_key
        result = None
        async with self._doc_section(doc_key):
            async with record.registry_lock:
                if not self._record_active(record):
                    return "terminated", None
                status = await self._revalidate_locked(record)
                if status == "ok":
                    with self.registry._lock:
                        generation = self.registry._revocation_gen
                    try:
                        result = await _blocking(self.registry.publish, record.actor, raw_text)
                    except AwarenessError as err:
                        if err.code == "awareness_disabled":
                            return "disabled", None
                        if err.code == "consent_required":
                            record.opt_out = True
                            record.subscribed = False
                            return "consent_required", None
                        # Disconnects in other rooms also invalidate a publish.
                        # Never replay it. Confirm the local policy before closing.
                        with self.registry._lock:
                            raced = generation != self.registry._revocation_gen
                        if err.code != "unauthorized" or not raced:
                            return "close", err.code
                        status = await self._revalidate_locked(record)
                    except Exception:
                        return "internal", None
                if status == "opted_out":
                    return "consent_required", None
                if status != "ok":
                    close = _close_for_status(status)
                    if close is None:
                        return "close", "unauthorized"
                    return ("disabled" if close[0] == CLOSE_AWARENESS_DISABLED else "close"), close[1]
            if result is not None:
                if not self._record_active(record):
                    return "terminated", None
                await self._deliver_locked(result.fanout, publisher=record, doc_key=doc_key)
        return "ok", None


def _gated_authorizer(gate, deployment: Callable[[], bool]):
    def authorize(request: AuthorizationRequest) -> AuthorizationDecision:
        if not _enabled_flag(deployment):
            return AuthorizationDecision(allowed=False, session_active=True)
        return gate.authorize(request)

    return authorize


def create_awareness_runtime(
    *,
    registry: EphemeralAwarenessRegistry | None = None,
    gate=None,
    deployment_enabled_callback: Callable[[], bool] | None = None,
    revalidate_seconds: float = REVALIDATE_INTERVAL_SECONDS,
    send_timeout: float = SEND_TIMEOUT_SECONDS,
) -> AwarenessWebSocketRuntime:
    deployment = (
        deployment_enabled_callback
        if deployment_enabled_callback is not None
        else deployment_enabled
    )
    gate = gate if gate is not None else LiveAwarenessGate()
    if registry is None:
        registry = ObservableAwarenessRegistry(gate, deployment)
    return AwarenessWebSocketRuntime(
        registry,
        gate,
        deployment,
        revalidate_seconds=revalidate_seconds,
        send_timeout=send_timeout,
    )


async def _receive_text(socket: WebSocket, max_bytes: int) -> str:
    message = await socket.receive()
    if message.get("type") == "websocket.disconnect":
        raise WebSocketDisconnect(message.get("code", 1000))
    if message.get("type") != "websocket.receive":
        raise AwarenessError("invalid_message")
    raw = message.get("text")
    if type(raw) is not str:
        raise AwarenessError("invalid_message")
    try:
        size = len(raw.encode("utf-8", errors="strict"))
    except UnicodeEncodeError:
        raise AwarenessError("invalid_message") from None
    if size > max_bytes:
        raise AwarenessError("capacity")
    return raw


def register_awareness_ws(
    app,
    origin: str,
    *,
    registry: EphemeralAwarenessRegistry | None = None,
    gate=None,
    deployment_enabled_callback: Callable[[], bool] | None = None,
    revalidate_seconds: float = REVALIDATE_INTERVAL_SECONDS,
    send_timeout: float = SEND_TIMEOUT_SECONDS,
    runtime: AwarenessWebSocketRuntime | None = None,
):
    """Mount the default-OFF awareness WebSocket endpoint on ``app``."""
    if type(origin) is not str or "://" not in origin:
        raise ValueError("origin must be an absolute URL")
    host = origin.split("://", 1)[1]
    if runtime is None:
        runtime = create_awareness_runtime(
            registry=registry,
            gate=gate,
            deployment_enabled_callback=deployment_enabled_callback,
            revalidate_seconds=revalidate_seconds,
            send_timeout=send_timeout,
        )
    app.state.awareness_ws = runtime

    async def _close_unaccepted(socket: WebSocket, code: int) -> None:
        try:
            await socket.close(code=code)
        except Exception:
            pass

    async def _serve(socket: WebSocket, note_id: str) -> None:
        runtime._bind_loop()
        if not runtime.is_enabled():
            await _close_unaccepted(socket, CLOSE_AWARENESS_DISABLED)
            return
        if (
            socket.headers.get("origin") != origin
            or socket.headers.get("host") != host
            or AWARENESS_PROTOCOL not in socket.scope.get("subprotocols", [])
        ):
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        workspace_id = _workspace_selector(socket.query_params, socket.headers)
        if workspace_id is None:
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        canonical = _canonical_uuid(note_id)
        if canonical is None:
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        cookie = socket.cookies.get("__Host-wiki", "")
        identity = await runtime.resolve(cookie, workspace_id, canonical)
        if identity is None:
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        if not runtime.is_enabled():
            await _close_unaccepted(socket, CLOSE_AWARENESS_DISABLED)
            return
        connection_id = "aw_" + secrets.token_hex(16)
        try:
            actor = AwarenessActor(
                tenant_id=TENANT_ID,
                workspace_id=identity.workspace_id,
                note_id=canonical,
                epoch=identity.epoch,
                user_id=identity.user_id,
                session_id=identity.session_id,
                connection_id=connection_id,
            )
        except (AwarenessError, ValueError, TypeError):
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        try:
            await socket.accept(subprotocol=AWARENESS_PROTOCOL)
        except Exception:
            return
        record = _Connection(
            connection_id=connection_id,
            actor=actor,
            identity=identity,
            socket=socket,
            send_lock=asyncio.Lock(),
            registry_lock=asyncio.Lock(),
            wake=asyncio.Event(),
        )
        runtime.connections[connection_id] = record
        incoming: asyncio.Task | None = None
        wake_task = asyncio.create_task(record.wake.wait())
        try:
            status = await runtime.revalidate(record)
            close = _close_for_status(status)
            if close is not None:
                await runtime.terminate(
                    connection_id, close_code=close[0], error_code=close[1]
                )
                return
            while True:
                if incoming is None:
                    incoming = asyncio.create_task(
                        _receive_text(socket, runtime.registry.config.max_frame_bytes)
                    )
                done, _ = await asyncio.wait(
                    {incoming, wake_task},
                    timeout=runtime.revalidate_seconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if wake_task in done or connection_id not in runtime.connections:
                    return
                if not done:
                    status = await runtime.revalidate(record)
                    close = _close_for_status(status)
                    if close is not None:
                        await runtime.terminate(
                            connection_id,
                            close_code=close[0],
                            error_code=close[1],
                        )
                        return
                    continue
                task = incoming
                incoming = None
                if task.cancelled():
                    continue
                error = task.exception()
                if error is not None:
                    if isinstance(error, WebSocketDisconnect):
                        return
                    if isinstance(error, AwarenessError):
                        await runtime.terminate(
                            connection_id,
                            close_code=CLOSE_POLICY_VIOLATION,
                            error_code=error.code,
                        )
                        return
                    await runtime.terminate(
                        connection_id, close_code=CLOSE_INTERNAL_ERROR
                    )
                    return
                raw_text = task.result()
                action, code = await runtime.handle_frame(record, raw_text)
                if action == "disabled":
                    await runtime.terminate(
                        connection_id, close_code=CLOSE_AWARENESS_DISABLED
                    )
                    return
                if action == "consent_required":
                    await runtime.send_error(record, "consent_required")
                    continue
                if action == "close":
                    await runtime.terminate(
                        connection_id,
                        close_code=CLOSE_POLICY_VIOLATION,
                        error_code=code,
                    )
                    return
                if action == "internal":
                    await runtime.terminate(
                        connection_id, close_code=CLOSE_INTERNAL_ERROR
                    )
                    return
                if action == "terminated":
                    return
                if not runtime._record_active(record):
                    return
        except asyncio.CancelledError:
            pass
        except Exception:
            await runtime.terminate(connection_id, close_code=CLOSE_INTERNAL_ERROR)
        finally:
            tasks = [wake_task]
            if incoming is not None:
                incoming.cancel()
                tasks.append(incoming)
            wake_task.cancel()
            try:
                await asyncio.gather(*tasks, return_exceptions=True)
            except asyncio.CancelledError:
                pass
            await runtime.terminate(connection_id)

    @app.websocket("/api/notes/{note_id}/awareness/ws", name="awareness_ws")
    async def awareness_websocket(socket: WebSocket, note_id: str) -> None:
        await _serve(socket, note_id)

    return runtime
