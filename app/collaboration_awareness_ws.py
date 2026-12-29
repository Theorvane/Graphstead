"""Default-OFF WebSocket runtime gate and server wiring for ephemeral awareness.

Tracking: Graphstead issue #46 (parent C2 #25).

This adapter exposes ``/api/notes/{note_id}/awareness/ws`` while preserving the
default-OFF deployment gate, editor-only visibility, default-ON opt-out, live
authorization, and zero-persistence guarantees of
``app/collaboration_awareness.py``.

Close/error contract (all reasons are detached and fixed codes only):
- Deployment flag off (default): close code ``4403`` before accepting the
  socket. No state is registered and no awareness frame is sent.
- Wrong Origin/Host, missing ``graphstead-awareness-v1`` subprotocol, query
  parameters, malformed note id, invalid/revoked session, viewer, unauthorized,
  or missing note: close code ``1008`` before accepting. These cases are
  indistinguishable to the client and never reveal note existence.
- Opted-out user (``user_awareness_preferences.opt_out=True``): the socket may
  stay connected but never subscribes, never publishes, and receives/fans out
  no awareness frames. Presence and subscriptions for the user are purged
  across tabs/documents; re-enabling restores valid sibling sessions.
- Invalid/oversized/unknown awareness frames: a sanitized ``{"type":"error",
  "code":...}`` frame followed by close code ``1008``.
- Live permission downgrade or revocation: sanitized error then close ``1008``.

Every live database/authorization read runs synchronously in a worker thread
(never on the asyncio event loop) and never acquires ``POLICY_LOCK``. No
persistent database write occurs on the WebSocket path; only the existing
read-only preference lookup is consulted, and live state stays in memory.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import secrets
from typing import Callable
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import WebSocket, WebSocketDisconnect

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
    validate_awareness_frame,
)
from .collaboration_store import db
from .domain.access import Principal
from .workspace_migration import DEFAULT

TENANT_ID = "graphstead"
# Deployment gate: must match awareness_api.DEPLOYMENT_ENABLED and stay OFF
# until a separately authorized enablement gate explicitly flips it.
DEPLOYMENT_ENABLED = False
CLOSE_POLICY_VIOLATION = 1008
CLOSE_AWARENESS_DISABLED = 4403
CLOSE_INTERNAL_ERROR = 1011
REVALIDATE_INTERVAL_SECONDS = 1.0
SEND_TIMEOUT_SECONDS = 2.0
MAX_COOKIE_CHARS = 256


def deployment_enabled() -> bool:
    """Return the explicit deployment gate; strictly OFF by default."""
    return DEPLOYMENT_ENABLED is True


def _enabled_flag(callback: Callable[[], bool]) -> bool:
    try:
        return callback() is True
    except Exception:
        return False


def _canonical_note_id(value: object) -> str | None:
    if type(value) is not str:
        return None
    try:
        canonical = str(UUID(value))
    except (ValueError, AttributeError):
        return None
    return canonical if value == canonical else None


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

    def _workspace_for(self, c, user_id: str, header: str | None) -> str | None:
        if header is not None:
            if type(header) is not str or not header:
                return None
            try:
                return str(UUID(header))
            except (ValueError, AttributeError):
                return None
        row = c.execute(
            '''SELECT workspace_id FROM workspace_members WHERE user_id=%s
              ORDER BY (workspace_id=%s) DESC, (role='owner') DESC, workspace_id LIMIT 1''',
            (user_id, DEFAULT),
        ).fetchone()
        return str(row["workspace_id"]) if row else None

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
        workspace_header: str | None,
        note_id: str,
    ) -> ConnectionIdentity | None:
        if type(cookie) is not str or not cookie or len(cookie) > MAX_COOKIE_CHARS:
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
            workspace_id = self._workspace_for(c, user_id, workspace_header)
            if workspace_id is None:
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
        with db() as c:
            if not self._session_active(c, identity.user_id, identity.session_id):
                return None
            scope = self._scope(identity.user_id, identity.workspace_id, identity.session_id)
            if self._role(c, scope, identity.note_id) != "editor":
                return None
            return ConnectionIdentity(
                user_id=identity.user_id,
                workspace_id=identity.workspace_id,
                note_id=identity.note_id,
                epoch=self._epoch(c, identity.note_id),
                session_id=identity.session_id,
                opt_out=self._opt_out(c, identity.user_id),
            )

    def authorize(self, request: AuthorizationRequest) -> AuthorizationDecision:
        if not isinstance(request, AuthorizationRequest):
            return AuthorizationDecision(allowed=False)
        with db() as c:
            if not self._session_active(c, request.user_id, request.session_id):
                return AuthorizationDecision(allowed=False, session_active=False)
            scope = self._scope(request.user_id, request.workspace_id, request.session_id)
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


async def _blocking(function, *args):
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A read query started before disconnect should settle before teardown;
        # Python worker threads cannot be interrupted by task cancellation.
        try:
            await task
        finally:
            raise


@dataclass
class _Connection:
    connection_id: str
    actor: AwarenessActor
    identity: ConnectionIdentity
    socket: WebSocket
    send_lock: asyncio.Lock
    wake: asyncio.Event
    subscribed: bool = False
    opt_out: bool = False
    closing: bool = False
    closed: bool = False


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

    def is_enabled(self) -> bool:
        return _enabled_flag(self.deployment)

    async def resolve(
        self,
        cookie: str,
        workspace_header: str | None,
        note_id: str,
    ) -> ConnectionIdentity | None:
        if not self.is_enabled():
            return None
        try:
            identity = await _blocking(self.gate.resolve, cookie, workspace_header, note_id)
        except Exception:
            return None
        return identity if isinstance(identity, ConnectionIdentity) else None

    async def _send(self, record: _Connection, payload: dict) -> bool:
        if record.closing or record.closed:
            return False
        return await self._send_raw(record, payload)

    async def _send_raw(self, record: _Connection, payload: dict) -> bool:
        try:
            async with asyncio.timeout(self.send_timeout):
                async with record.send_lock:
                    await record.socket.send_json(payload)
            return True
        except Exception:
            return False

    async def send_error(self, record: _Connection, code: str) -> None:
        safe_code = code if code in VALID_ERROR_CODES else "unauthorized"
        await self._send(record, {"type": "error", "code": safe_code})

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
        if error_code is not None:
            safe_code = error_code if error_code in VALID_ERROR_CODES else "unauthorized"
            try:
                await self._send_raw(record, {"type": "error", "code": safe_code})
            except asyncio.CancelledError:
                pass
        if close_code is not None:
            try:
                async with asyncio.timeout(self.send_timeout):
                    async with record.send_lock:
                        await record.socket.close(code=close_code)
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        record.closed = True
        try:
            await _blocking(self.registry.on_disconnect, connection_id)
        except asyncio.CancelledError:
            # The worker cleanup task finishes before `_blocking` re-raises.
            pass
        except Exception:
            pass
        record.wake.set()

    def _opt_in_if_needed(self, actor: AwarenessActor) -> None:
        if self.registry.get_preference(actor).opt_out:
            self.registry.opt_in(actor, consent_granted=True)

    async def _opt_out_purge(self, actor: AwarenessActor) -> None:
        try:
            await _blocking(self.registry.opt_out, actor)
        except Exception:
            pass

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

    async def revalidate(
        self,
        record: _Connection,
        *,
        send_snapshot: bool = True,
    ) -> str:
        """Re-check live gate and subscribe if needed.

        Returns one of ``ok``, ``opted_out``, ``disabled``, ``denied``,
        ``forbidden_viewer``, or ``epoch_changed``.
        """
        if record.closed:
            return "denied"
        if not self.is_enabled():
            return "disabled"
        try:
            identity = await _blocking(self.gate.check_connection, record.identity)
        except Exception:
            identity = None
        if not isinstance(identity, ConnectionIdentity):
            return "denied"
        if identity.epoch != record.actor.epoch:
            return "epoch_changed"
        record.identity = identity
        actor = record.actor
        if identity.opt_out:
            record.subscribed = False
            if not record.opt_out:
                record.opt_out = True
                await self._opt_out_purge(actor)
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
            record.subscribed = True
            if send_snapshot and not await self._send(record, snapshot):
                return "denied"
        return "ok"

    async def deliver(self, fanout) -> None:
        for delivery in fanout.deliveries:
            record = self.connections.get(delivery.connection_id)
            if record is None or record.closing or record.closed or record.opt_out:
                continue
            if not await self._send(record, delivery.payload):
                await self.terminate(record.connection_id, close_code=CLOSE_INTERNAL_ERROR)
        for connection_id in fanout.evicted_connections:
            await self._handle_evicted(connection_id)

    async def _handle_evicted(self, connection_id: str) -> None:
        record = self.connections.get(connection_id)
        if record is None or record.closing or record.closed:
            return
        record.subscribed = False
        if not self.is_enabled():
            await self.terminate(connection_id, close_code=CLOSE_AWARENESS_DISABLED)
            return
        try:
            identity = await _blocking(self.gate.check_connection, record.identity)
        except Exception:
            identity = None
        if identity is None:
            await self.terminate(
                connection_id,
                close_code=CLOSE_POLICY_VIOLATION,
                error_code="unauthorized",
            )
            return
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
                await self._opt_out_purge(record.actor)
            return
        if record.opt_out:
            return
        # Still an authorized editor (for example after a transient registry
        # eviction): keep the socket open; the next frame/refresh resubscribes.

    async def handle_frame(self, record: _Connection, raw_text: str) -> str:
        """Validate and publish one inbound frame; return a lifecycle action."""
        try:
            validate_awareness_frame(
                raw_text,
                expected_epoch=record.actor.epoch,
                max_bytes=self.registry.config.max_frame_bytes,
            )
            result = await _blocking(self.registry.publish, record.actor, raw_text)
        except AwarenessError as err:
            if err.code == "awareness_disabled":
                return "disabled"
            if err.code == "consent_required":
                record.opt_out = True
                record.subscribed = False
                await self._opt_out_purge(record.actor)
                await self.send_error(record, err.code)
                return "opted_out_error"
            await self.terminate(
                record.connection_id,
                close_code=CLOSE_POLICY_VIOLATION,
                error_code=err.code,
            )
            return "terminated"
        except Exception:
            await self.terminate(
                record.connection_id,
                close_code=CLOSE_INTERNAL_ERROR,
            )
            return "terminated"
        await self.deliver(result.fanout)
        return "ok"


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


def _gated_authorizer(gate, deployment: Callable[[], bool]):
    def authorize(request: AuthorizationRequest) -> AuthorizationDecision:
        if not _enabled_flag(deployment):
            return AuthorizationDecision(allowed=False, session_active=True)
        return gate.authorize(request)

    return authorize


def register_awareness_ws(
    app,
    origin: str,
    *,
    registry: EphemeralAwarenessRegistry | None = None,
    gate=None,
    deployment_enabled_callback: Callable[[], bool] | None = None,
    revalidate_seconds: float = REVALIDATE_INTERVAL_SECONDS,
    send_timeout: float = SEND_TIMEOUT_SECONDS,
):
    """Mount the default-OFF awareness WebSocket endpoint on ``app``."""
    if type(origin) is not str or "://" not in origin:
        raise ValueError("origin must be an absolute URL")
    host = origin.split("://", 1)[1]
    deployment = (
        deployment_enabled_callback
        if deployment_enabled_callback is not None
        else deployment_enabled
    )
    gate = gate if gate is not None else LiveAwarenessGate()
    if registry is None:
        registry = EphemeralAwarenessRegistry(
            _gated_authorizer(gate, deployment),
            config=AwarenessConfig(enabled=_enabled_flag(deployment)),
        )
    runtime = AwarenessWebSocketRuntime(
        registry,
        gate,
        deployment,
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
        if not runtime.is_enabled():
            await _close_unaccepted(socket, CLOSE_AWARENESS_DISABLED)
            return
        if (
            socket.headers.get("origin") != origin
            or socket.headers.get("host") != host
            or AWARENESS_PROTOCOL not in socket.scope.get("subprotocols", [])
            or bool(socket.query_params)
        ):
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        canonical = _canonical_note_id(note_id)
        if canonical is None:
            await _close_unaccepted(socket, CLOSE_POLICY_VIOLATION)
            return
        cookie = socket.cookies.get("__Host-wiki", "")
        identity = await runtime.resolve(
            cookie,
            socket.headers.get("x-workspace-id"),
            canonical,
        )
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
            wake=asyncio.Event(),
        )
        runtime.connections[connection_id] = record
        incoming: asyncio.Task | None = None
        wake_task = asyncio.create_task(record.wake.wait())
        try:
            status = await runtime.revalidate(record)
            if status == "disabled":
                await runtime.terminate(connection_id, close_code=CLOSE_AWARENESS_DISABLED)
                return
            if status in ("denied", "forbidden_viewer", "epoch_changed"):
                await runtime.terminate(
                    connection_id,
                    close_code=CLOSE_POLICY_VIOLATION,
                    error_code="epoch_changed" if status == "epoch_changed" else "unauthorized",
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
                    if status == "disabled":
                        await runtime.terminate(
                            connection_id, close_code=CLOSE_AWARENESS_DISABLED
                        )
                        return
                    if status in ("denied", "forbidden_viewer"):
                        await runtime.terminate(
                            connection_id,
                            close_code=CLOSE_POLICY_VIOLATION,
                            error_code="unauthorized",
                        )
                        return
                    if status == "epoch_changed":
                        await runtime.terminate(
                            connection_id,
                            close_code=CLOSE_POLICY_VIOLATION,
                            error_code="epoch_changed",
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
                status = await runtime.revalidate(record)
                if status == "disabled":
                    await runtime.terminate(
                        connection_id, close_code=CLOSE_AWARENESS_DISABLED
                    )
                    return
                if status in ("denied", "forbidden_viewer"):
                    await runtime.terminate(
                        connection_id,
                        close_code=CLOSE_POLICY_VIOLATION,
                        error_code="unauthorized",
                    )
                    return
                if status == "epoch_changed":
                    await runtime.terminate(
                        connection_id,
                        close_code=CLOSE_POLICY_VIOLATION,
                        error_code="epoch_changed",
                    )
                    return
                if status == "opted_out":
                    await runtime.send_error(record, "consent_required")
                    continue
                action = await runtime.handle_frame(record, raw_text)
                if action in ("disabled",):
                    await runtime.terminate(
                        connection_id, close_code=CLOSE_AWARENESS_DISABLED
                    )
                    return
                if action == "terminated":
                    return
                if record.closed or connection_id not in runtime.connections:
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
