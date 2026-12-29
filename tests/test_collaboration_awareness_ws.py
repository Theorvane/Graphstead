"""Offline in-process ASGI tests for the default-OFF awareness WebSocket gate.

Tracking: Graphstead issue #46 (parent C2 #25). Uses synthetic ``.invalid``
fixtures only: zero Docker containers, zero PostgreSQL/S3/Neo4j/network calls,
and zero deployment enablement.
"""
from __future__ import annotations

import ast
import asyncio
import contextlib
import json
import os
import pathlib
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

import httpx
from anyio import CancelScope
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.datastructures import Headers, QueryParams
from starlette.websockets import WebSocketDisconnect

from app import awareness_api
from app import collaboration_awareness_ws as awareness_ws
from app.collaboration_awareness import (
    AWARENESS_PROTOCOL,
    HANDLE_PREFIX,
    SAFE_PALETTE,
    AwarenessConfig,
    AuthorizationDecision,
    AuthorizationRequest,
    EphemeralAwarenessRegistry,
)
from app.collaboration_awareness_ws import (
    CLOSE_AWARENESS_DISABLED,
    CLOSE_INTERNAL_ERROR,
    CLOSE_POLICY_VIOLATION,
    ConnectionIdentity,
    create_awareness_runtime,
    register_awareness_ws,
)

ORIGIN = "https://example.invalid"
HOST = "example.invalid"
WORKSPACE = "00000000-0000-4000-8000-000000000010"
WORKSPACE_UPPER = "00000000-0000-4000-8000-0000000000AB"
NOTE_1 = "00000000-0000-4000-8000-000000000101"
NOTE_2 = "00000000-0000-4000-8000-000000000102"
NOTE_MISSING = "00000000-0000-4000-8000-000000000999"
EPOCH_1 = "00000000-0000-4000-8000-000000001001"
EPOCH_2 = "00000000-0000-4000-8000-000000001002"


@contextlib.contextmanager
def awareness_env(value):
    previous = os.environ.get("AWARENESS_ENABLED")
    if value is None:
        os.environ.pop("AWARENESS_ENABLED", None)
    else:
        os.environ["AWARENESS_ENABLED"] = value
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop("AWARENESS_ENABLED", None)
        else:
            os.environ["AWARENESS_ENABLED"] = previous


def valid_frame(
    *,
    epoch: str = EPOCH_1,
    state: str = "active",
    clock: int = 1,
    display_name: str | None = None,
) -> dict:
    if state == "clear":
        return {"type": "awareness", "version": 1, "epoch": epoch, "state": "clear"}
    frame: dict = {
        "type": "awareness",
        "version": 1,
        "epoch": epoch,
        "state": "active",
        "selection": {
            "root": "body",
            "anchor": {"kind": "item", "client": 101, "clock": clock, "assoc": -1},
            "head": {"kind": "item", "client": 101, "clock": clock + 2, "assoc": 0},
        },
    }
    if display_name is not None:
        frame["display_name"] = display_name
    return frame


class FakeGate:
    """Deterministic in-memory replacement for LiveAwarenessGate."""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.sessions: dict[str, tuple[str, str, str]] = {}
        self.active_sessions: set[tuple[str, str]] = set()
        self.grants: dict[tuple[str, str, str], str] = {}
        self.epochs: dict[str, str] = {NOTE_1: EPOCH_1, NOTE_2: EPOCH_2}
        self.opted_out: set[str] = set()
        self.access_version = 1
        self.resolve_calls = 0
        self.check_calls = 0
        self.authorize_calls = 0
        self.check_users: list[str] = []
        self.check_hook = None

    def add_session(
        self,
        cookie: str,
        user_id: str,
        session_id: str,
        workspace_id: str = WORKSPACE,
    ) -> None:
        with self.lock:
            self.sessions[cookie] = (user_id, session_id, workspace_id)
            self.active_sessions.add((user_id, session_id))

    def grant(self, user_id: str, note_id: str, role: str, workspace_id: str = WORKSPACE) -> None:
        with self.lock:
            self.grants[(user_id, workspace_id, note_id)] = role

    def revoke_session(self, user_id: str, session_id: str) -> None:
        with self.lock:
            self.active_sessions.discard((user_id, session_id))
            self.access_version += 1

    def set_opt_out(self, user_id: str, opted_out: bool) -> None:
        with self.lock:
            if opted_out:
                self.opted_out.add(user_id)
            else:
                self.opted_out.discard(user_id)
            self.access_version += 1

    def resolve(
        self,
        cookie: str,
        workspace_header: str | None,
        note_id: str,
    ) -> ConnectionIdentity | None:
        with self.lock:
            self.resolve_calls += 1
            session = self.sessions.get(cookie)
            if session is None:
                return None
            user_id, session_id, workspace_id = session
            if (user_id, session_id) not in self.active_sessions:
                return None
            if workspace_header is None:
                return None
            try:
                if str(UUID(workspace_header)) != workspace_id:
                    return None
            except ValueError:
                return None
            if self.grants.get((user_id, workspace_id, note_id)) != "editor":
                return None
            epoch = self.epochs.get(note_id)
            if epoch is None:
                return None
            return ConnectionIdentity(
                user_id=user_id,
                workspace_id=workspace_id,
                note_id=note_id,
                epoch=epoch,
                session_id=session_id,
                opt_out=user_id in self.opted_out,
            )

    def check_connection(
        self,
        identity: ConnectionIdentity,
    ) -> ConnectionIdentity | None:
        with self.lock:
            self.check_calls += 1
            self.check_users.append(identity.user_id)
            hook = self.check_hook
        if hook is not None:
            hook(identity)
        with self.lock:
            if (identity.user_id, identity.session_id) not in self.active_sessions:
                return None
            if (
                self.grants.get(
                    (identity.user_id, identity.workspace_id, identity.note_id)
                )
                != "editor"
            ):
                return None
            epoch = self.epochs.get(identity.note_id)
            if epoch is None:
                return None
            return ConnectionIdentity(
                user_id=identity.user_id,
                workspace_id=identity.workspace_id,
                note_id=identity.note_id,
                epoch=epoch,
                session_id=identity.session_id,
                opt_out=identity.user_id in self.opted_out,
            )

    def authorize(self, request: AuthorizationRequest) -> AuthorizationDecision:
        with self.lock:
            self.authorize_calls += 1
            if (request.user_id, request.session_id) not in self.active_sessions:
                return AuthorizationDecision(
                    allowed=False,
                    session_active=False,
                    access_version=self.access_version,
                )
            role = self.grants.get(
                (request.user_id, request.workspace_id, request.note_id)
            )
            if role is None:
                return AuthorizationDecision(
                    allowed=False,
                    session_active=True,
                    access_version=self.access_version,
                )
            if role == "viewer":
                return AuthorizationDecision(
                    allowed=True,
                    can_read=True,
                    can_write=False,
                    role="viewer",
                    session_active=True,
                    access_version=self.access_version,
                )
            if request.user_id in self.opted_out:
                return AuthorizationDecision(
                    allowed=False,
                    can_read=True,
                    can_write=True,
                    role="editor",
                    session_active=True,
                    access_version=self.access_version,
                )
            epoch = self.epochs.get(request.note_id)
            if epoch is None or request.epoch != epoch:
                return AuthorizationDecision(
                    allowed=False,
                    can_read=True,
                    can_write=True,
                    role="editor",
                    session_active=True,
                    access_version=self.access_version,
                )
            return AuthorizationDecision(
                allowed=True,
                can_read=True,
                can_write=True,
                role="editor",
                session_active=True,
                access_version=self.access_version,
            )


class AwarenessWebSocketTests(unittest.TestCase):
    def setUp(self) -> None:
        # Ensure the real deployment default is OFF before every test.
        previous_env = os.environ.pop("AWARENESS_ENABLED", None)
        self.addCleanup(self._restore_env, previous_env)
        self.assertFalse(awareness_ws.deployment_enabled())
        self.assertFalse(awareness_api.deployment_enabled())
        self.gate = FakeGate()
        self.gate.add_session("alice-1", "user-alice", "sess-alice-1")
        self.gate.add_session("alice-2", "user-alice", "sess-alice-1b")
        self.gate.add_session("bob-1", "user-bob", "sess-bob-1")
        self.gate.add_session("carol-1", "user-carol", "sess-carol-1")
        self.gate.add_session("dave-1", "user-dave", "sess-dave-1")
        self.gate.grant("user-alice", NOTE_1, "editor")
        self.gate.grant("user-alice", NOTE_2, "editor")
        self.gate.grant("user-bob", NOTE_1, "editor")
        self.gate.grant("user-bob", NOTE_2, "editor")
        self.gate.grant("user-carol", NOTE_1, "viewer")
        self.state = {"enabled": True}
        self.registry = EphemeralAwarenessRegistry(
            self.gate.authorize,
            config=AwarenessConfig(
                enabled=True,
                max_frames_per_window_per_connection=1000,
                max_frames_per_window_per_user=2000,
                max_frames_per_window_per_document=5000,
                max_frames_per_window_per_tenant=10000,
            ),
        )
        self.app = FastAPI()
        self.runtime = register_awareness_ws(
            self.app,
            ORIGIN,
            registry=self.registry,
            gate=self.gate,
            deployment_enabled_callback=lambda: self.state["enabled"],
            revalidate_seconds=10.0,
            send_timeout=1.0,
        )
        self.client_context = TestClient(self.app, base_url=ORIGIN)
        self.client = self.client_context.__enter__()
        self.addCleanup(self.client_context.__exit__, None, None, None)

    def _restore_env(self, previous):
        if previous is None:
            os.environ.pop("AWARENESS_ENABLED", None)
        else:
            os.environ["AWARENESS_ENABLED"] = previous

    # -- helpers ---------------------------------------------------------

    def connect(self, cookie: str, note_id: str = NOTE_1, **overrides):
        headers = {
            "Origin": ORIGIN,
            "Host": HOST,
            "Cookie": f"__Host-wiki={cookie}",
            "Sec-WebSocket-Protocol": AWARENESS_PROTOCOL,
        }
        headers.update(overrides.pop("headers", {}))
        protocol = overrides.pop("protocol", AWARENESS_PROTOCOL)
        if protocol is None:
            headers.pop("Sec-WebSocket-Protocol", None)
        path = overrides.pop(
            "path", f"/api/notes/{note_id}/awareness/ws?workspace={WORKSPACE}"
        )
        return self.client.websocket_connect(
            path,
            headers=headers,
            subprotocols=[protocol] if protocol is not None else None,
        )

    def expect_snapshot(self, socket) -> dict:
        message = socket.receive_json()
        self.assertEqual(message["type"], "awareness_snapshot")
        self.assertEqual(set(message), {"type", "version", "epoch", "seq", "participants"})
        return message

    def expect_event(self, socket, *, action: str = "upsert") -> dict:
        message = socket.receive_json()
        self.assertEqual(message["type"], "awareness_event")
        self.assertEqual(message["action"], action)
        return message

    def expect_event_allowing_snapshot(self, socket, *, action: str = "upsert") -> dict:
        while True:
            message = socket.receive_json()
            if message["type"] == "awareness_snapshot":
                continue
            self.assertEqual(message["type"], "awareness_event")
            self.assertEqual(message["action"], action)
            return message

    def expect_error_and_close(self, socket, code: str) -> None:
        message = socket.receive_json()
        self.assertEqual(message, {"type": "error", "code": code})
        with self.assertRaises(WebSocketDisconnect) as ctx:
            socket.receive_json()
        self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)

    def registry_maps_clean(self, *, allow_consents: bool = False) -> bool:
        return (
            self.registry._entries == {}
            and self.registry._subscribers == {}
            and self.registry._doc_seq == {}
            and self.registry._conn_rates == {}
            and self.registry._user_rates == {}
            and self.registry._doc_rates == {}
            and self.registry._tenant_rates == {}
            and (allow_consents or self.registry._consents == {})
        )

    def assert_registry_clean(self, *, allow_consents: bool = False) -> None:
        self.assertEqual(self.registry._entries, {})
        self.assertEqual(self.registry._subscribers, {})
        self.assertEqual(self.registry._doc_seq, {})
        self.assertEqual(self.registry._conn_rates, {})
        self.assertEqual(self.registry._user_rates, {})
        self.assertEqual(self.registry._doc_rates, {})
        self.assertEqual(self.registry._tenant_rates, {})
        if not allow_consents:
            self.assertEqual(self.registry._consents, {})

    def wait_until(self, predicate, timeout: float = 3.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.01)
        self.fail("condition was not satisfied before timeout")

    # -- tests -----------------------------------------------------------

    def test_default_off_deployment_gate_rejects_without_state_or_frames(self):
        default_app = FastAPI()
        with patch.object(
            awareness_ws,
            "db",
            side_effect=AssertionError("default-OFF gate must not query DB"),
        ):
            default_runtime = register_awareness_ws(default_app, ORIGIN)
        self.assertFalse(default_runtime.registry.enabled)
        self.assertFalse(default_runtime.is_enabled())
        with TestClient(default_app, base_url=ORIGIN) as default_client:
            with self.assertRaises(WebSocketDisconnect) as ctx:
                with default_client.websocket_connect(
                    f"/api/notes/{NOTE_1}/awareness/ws",
                    headers={
                        "Origin": ORIGIN,
                        "Host": HOST,
                        "Cookie": "__Host-wiki=alice-1",
                        "Sec-WebSocket-Protocol": AWARENESS_PROTOCOL,
                    },
                    subprotocols=[AWARENESS_PROTOCOL],
                ) as socket:
                    socket.receive_json()
        self.assertEqual(ctx.exception.code, CLOSE_AWARENESS_DISABLED)
        self.assertEqual(default_runtime.connections, {})
        self.assertEqual(default_runtime.registry.active_count(), 0)
        for attr in (
            "_entries",
            "_subscribers",
            "_consents",
            "_doc_seq",
            "_conn_rates",
            "_user_rates",
            "_doc_rates",
            "_tenant_rates",
        ):
            self.assertEqual(getattr(default_runtime.registry, attr), {}, attr)

        # Explicitly disabled runtime with an otherwise enabled registry also
        # accepts no connection, calls no gate, registers zero state/frames.
        self.state["enabled"] = False
        calls_before = self.gate.resolve_calls
        with self.assertRaises(WebSocketDisconnect) as ctx:
            with self.connect("alice-1") as socket:
                socket.receive_json()
        self.assertEqual(ctx.exception.code, CLOSE_AWARENESS_DISABLED)
        self.assertEqual(self.gate.resolve_calls, calls_before)
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

    def test_env_deployment_flag_literal_one_controls_handshake(self):
        cases = (
            (None, False),
            ("", False),
            ("0", False),
            ("true", False),
            ("yes", False),
            ("2", False),
            (" 1", False),
            ("1 ", False),
            ("1", True),
        )
        headers = {
            "Origin": ORIGIN,
            "Host": HOST,
            "Cookie": "__Host-wiki=alice-1",
            "Sec-WebSocket-Protocol": AWARENESS_PROTOCOL,
        }
        path = f"/api/notes/{NOTE_1}/awareness/ws?workspace={WORKSPACE}"
        for value, expected in cases:
            with self.subTest(value=value):
                gate = FakeGate()
                gate.add_session("alice-1", "user-alice", "sess-alice-1")
                gate.grant("user-alice", NOTE_1, "editor")
                app = FastAPI()
                with awareness_env(value):
                    runtime = register_awareness_ws(
                        app,
                        ORIGIN,
                        gate=gate,
                        revalidate_seconds=10.0,
                        send_timeout=1.0,
                    )
                    with TestClient(app, base_url=ORIGIN) as client:
                        if expected:
                            with client.websocket_connect(
                                path,
                                headers=headers,
                                subprotocols=[AWARENESS_PROTOCOL],
                            ) as socket:
                                message = socket.receive_json()
                            self.assertEqual(message["type"], "awareness_snapshot")
                            self.assertGreaterEqual(gate.resolve_calls, 1)
                        else:
                            with self.assertRaises(WebSocketDisconnect) as ctx:
                                with client.websocket_connect(
                                    path,
                                    headers=headers,
                                    subprotocols=[AWARENESS_PROTOCOL],
                                ) as socket:
                                    socket.receive_json()
                            self.assertEqual(ctx.exception.code, CLOSE_AWARENESS_DISABLED)
                            self.assertEqual(gate.resolve_calls, 0)
                            self.assertEqual(runtime.connections, {})
                            self.assertEqual(runtime.registry.active_count(), 0)

    def test_workspace_selector_accepts_query_or_header_and_rejects_invalid(self):
        with self.connect("alice-1") as socket:
            self.expect_snapshot(socket)
        no_query = f"/api/notes/{NOTE_1}/awareness/ws"
        with self.connect(
            "alice-1", path=no_query, headers={"X-Workspace-Id": WORKSPACE}
        ) as socket:
            self.expect_snapshot(socket)
        self.wait_until(
            lambda: self.runtime.connections == {} and self.registry_maps_clean()
        )
        resolve_before = self.gate.resolve_calls
        rejected = (
            {"path": no_query},
            {
                "path": f"{no_query}?workspace={WORKSPACE}",
                "headers": {"X-Workspace-Id": WORKSPACE},
            },
            {"path": f"{no_query}?workspace={WORKSPACE}&workspace={WORKSPACE}"},
            {"path": f"{no_query}?workspace={WORKSPACE}&workspace={WORKSPACE_UPPER.lower()}"},
            {"path": f"{no_query}?workspace={WORKSPACE}&debug=1"},
            {"path": f"{no_query}?debug=1", "headers": {"X-Workspace-Id": WORKSPACE}},
            {"path": f"{no_query}?workspace=not-a-uuid"},
            {"path": f"{no_query}?workspace="},
            {"path": f"{no_query}?workspace={WORKSPACE_UPPER}"},
            {"path": f"{no_query}?WORKSPACE={WORKSPACE}"},
            {"path": no_query, "headers": {"X-Workspace-Id": ""}},
            {"path": no_query, "headers": {"X-Workspace-Id": "not-a-uuid"}},
            {"path": no_query, "headers": {"X-Workspace-Id": WORKSPACE_UPPER}},
        )
        for overrides in rejected:
            with self.subTest(overrides=overrides):
                with self.assertRaises(WebSocketDisconnect) as ctx:
                    with self.connect("alice-1", **overrides) as socket:
                        socket.receive_json()
                self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)
        self.assertEqual(self.gate.resolve_calls, resolve_before)
        self.assertIsNone(
            awareness_ws._workspace_selector(
                QueryParams(),
                Headers(
                    raw=[
                        (b"x-workspace-id", WORKSPACE.encode()),
                        (b"x-workspace-id", WORKSPACE.encode()),
                    ]
                ),
            )
        )
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

    def test_unauthenticated_invalid_and_revoked_sessions_rejected_identically(self):
        # Missing cookie, unknown cookie, and revoked session all close 1008
        # before accept with zero state and no note-existence distinction.
        self.gate.revoke_session("user-alice", "sess-alice-1b")
        cases = (
            {"cookie": ""},
            {"cookie": "unknown-cookie"},
            {"cookie": "alice-2"},
        )
        for case in cases:
            with self.subTest(case=case):
                with self.assertRaises(WebSocketDisconnect) as ctx:
                    with self.connect(case["cookie"]) as socket:
                        socket.receive_json()
                self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

        # Invalid origin/host/protocol, query parameters, and malformed note
        # ids are rejected identically before any gate lookup.
        resolve_before = self.gate.resolve_calls
        bad_requests = (
            {"headers": {"Origin": "https://evil.invalid"}},
            {"headers": {"Host": "evil.invalid"}},
            {"protocol": None},
            {"path": f"/api/notes/{NOTE_1}/awareness/ws?debug=1"},
            {"path": "/api/notes/not-a-uuid/awareness/ws"},
        )
        for overrides in bad_requests:
            with self.subTest(overrides=overrides):
                with self.assertRaises(WebSocketDisconnect) as ctx:
                    with self.connect("alice-1", **overrides) as socket:
                        socket.receive_json()
                self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)
        self.assertEqual(self.gate.resolve_calls, resolve_before)
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

    def test_viewer_unauthorized_and_missing_note_rejected_identically(self):
        # Viewer on the document, no-grant user, and nonexistent note all get
        # the same pre-accept close with zero frames/handles/cursors/names.
        for cookie, note_id in (
            ("carol-1", NOTE_1),
            ("dave-1", NOTE_1),
            ("alice-1", NOTE_MISSING),
        ):
            with self.subTest(cookie=cookie, note_id=note_id):
                with self.assertRaises(WebSocketDisconnect) as ctx:
                    with self.connect(cookie, note_id) as socket:
                        socket.receive_json()
                self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

    def test_authorized_two_editor_publish_fanout_and_cross_doc_isolation(self):
        with self.connect("alice-1", NOTE_1) as alice_ws:
            self.assertEqual(self.expect_snapshot(alice_ws)["participants"], [])
            with self.connect("bob-1", NOTE_1) as bob_ws:
                self.assertEqual(self.expect_snapshot(bob_ws)["participants"], [])
                with self.connect("bob-1", NOTE_2) as bob_doc2_ws:
                    self.assertEqual(self.expect_snapshot(bob_doc2_ws)["participants"], [])
                    alice_ws.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=42, display_name="Alice"))
                    )
                    for socket in (alice_ws, bob_ws):
                        event = self.expect_event(socket)
                        participant = event["participant"]
                        self.assertTrue(participant["handle"].startswith(HANDLE_PREFIX))
                        self.assertIn(participant["color"], SAFE_PALETTE)
                        self.assertEqual(participant["display_name"], "Alice")
                        self.assertEqual(participant["selection"]["root"], "body")
                        self.assertEqual(participant["selection"]["anchor"]["clock"], 42)
                        serialized = json.dumps(event)
                        for forbidden in (
                            "user-alice",
                            "alice-1",
                            "sess-alice",
                            WORKSPACE,
                            NOTE_1,
                        ):
                            self.assertNotIn(forbidden, serialized)

                    bob_doc2_ws.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_2, clock=7, display_name="BobDoc2"))
                    )
                    doc2_event = self.expect_event(bob_doc2_ws)
                    self.assertEqual(doc2_event["participant"]["display_name"], "BobDoc2")

                    # Alice's note-1 stream must not contain the note-2 event.
                    alice_ws.send_text(json.dumps(valid_frame(epoch=EPOCH_1, state="clear")))
                    first_alice_after_doc2 = self.expect_event(alice_ws, action="remove")
                    self.assertNotIn("BobDoc2", json.dumps(first_alice_after_doc2))
                    bob_remove = self.expect_event(bob_ws, action="remove")
                    self.assertEqual(
                        bob_remove["handle"], first_alice_after_doc2["handle"]
                    )

    def test_opt_out_purges_blocks_both_directions_and_re_enable_preserves_sibling(self):
        with self.connect("alice-1", NOTE_1) as alice_one:
            self.expect_snapshot(alice_one)
            with self.connect("alice-2", NOTE_1) as alice_two:
                self.expect_snapshot(alice_two)
                with self.connect("bob-1", NOTE_1) as bob_ws:
                    self.expect_snapshot(bob_ws)
                    alice_one.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="Alice"))
                    )
                    for socket in (alice_one, alice_two, bob_ws):
                        self.expect_event(socket)
                    self.assertEqual(self.registry.active_count(), 1)

                    # Opt-out from settings purges all Alice tabs/documents and
                    # blocks further publishes while keeping socket entries alive.
                    self.gate.set_opt_out("user-alice", True)
                    alice_one.send_text(json.dumps(valid_frame(epoch=EPOCH_1, clock=2)))
                    self.assertEqual(
                        alice_one.receive_json(),
                        {"type": "error", "code": "consent_required"},
                    )
                    alice_two.send_text(json.dumps(valid_frame(epoch=EPOCH_1, clock=3)))
                    self.assertEqual(
                        alice_two.receive_json(),
                        {"type": "error", "code": "consent_required"},
                    )
                    self.assertEqual(self.registry.active_count(), 0)
                    for subs in self.registry._subscribers.values():
                        for actor in subs.values():
                            self.assertEqual(actor.user_id, "user-bob")
                    self.assertEqual(len(self.runtime.connections), 3)

                    # Bob's publish must not fan out to opted-out Alice.
                    bob_ws.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=4, display_name="Bob"))
                    )
                    bob_event = self.expect_event_allowing_snapshot(bob_ws)
                    self.assertEqual(bob_event["participant"]["display_name"], "Bob")

                    # Alice's next frame receives consent_required, not Bob's
                    # queued event: confirms zero fanout in the recipient direction.
                    alice_one.send_text(json.dumps(valid_frame(epoch=EPOCH_1, clock=5)))
                    self.assertEqual(
                        alice_one.receive_json(),
                        {"type": "error", "code": "consent_required"},
                    )
                    self.assertEqual(self.registry.active_count(), 1)

                    # Re-enable: sibling tab recovers without reconnecting and publishes.
                    self.gate.set_opt_out("user-alice", False)
                    alice_two.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=6, display_name="AliceTwo"))
                    )
                    snapshot = alice_two.receive_json()
                    self.assertEqual(snapshot["type"], "awareness_snapshot")
                    self.assertEqual(
                        [p["display_name"] for p in snapshot["participants"]], ["Bob"]
                    )
                    event = self.expect_event(alice_two)
                    self.assertEqual(event["participant"]["display_name"], "AliceTwo")
                    bob_receive = self.expect_event_allowing_snapshot(bob_ws)
                    self.assertEqual(bob_receive["participant"]["display_name"], "AliceTwo")

                    # Original sibling connection was preserved and can rejoin too.
                    alice_one.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=7, display_name="AliceOne"))
                    )
                    snapshot = alice_one.receive_json()
                    self.assertEqual(snapshot["type"], "awareness_snapshot")
                    event = self.expect_event(alice_one)
                    self.assertEqual(event["participant"]["display_name"], "AliceOne")

    def test_malformed_oversized_unknown_and_conflicting_frames_rejected(self):
        cases = (
            ("malformed_json", "{"),
            ("oversized", "{" + "a" * 3000),
            (
                "unknown_field",
                json.dumps({**valid_frame(epoch=EPOCH_1), "user_id": "user-alice"}),
            ),
            (
                "duplicate_key",
                '{"type":"awareness","version":1,"epoch":"'
                + EPOCH_1
                + '","state":"active","state":"clear"}',
            ),
            (
                "wrong_epoch",
                json.dumps(valid_frame(epoch=EPOCH_2)),
            ),
        )
        expected_codes = {
            "malformed_json": "invalid_message",
            "oversized": "capacity",
            "unknown_field": "invalid_message",
            "duplicate_key": "invalid_message",
            "wrong_epoch": "epoch_changed",
        }
        for name, raw in cases:
            with self.subTest(case=name):
                with self.connect("alice-1", NOTE_1) as socket:
                    self.expect_snapshot(socket)
                    socket.send_text(raw)
                    self.expect_error_and_close(socket, expected_codes[name])
                self.wait_until(
                    lambda: self.runtime.connections == {}
                    and self.registry_maps_clean()
                )
                self.assert_registry_clean()

    def test_disconnect_cleanup_preserves_sibling_and_zero_map_leaks(self):
        with self.connect("alice-2", NOTE_1) as alice_two:
            self.expect_snapshot(alice_two)
            with self.connect("alice-1", NOTE_1) as alice_one:
                self.expect_snapshot(alice_one)
                alice_one.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="Alice"))
                )
                self.expect_event(alice_one)
                self.expect_event(alice_two)
                self.assertEqual(self.registry.active_count(), 1)
                self.assertEqual(len(self.runtime.connections), 2)

            # Closing tab one removes only its entry/subscription.
            self.wait_until(
                lambda: len(self.runtime.connections) == 1
                and self.registry.active_count() == 0
            )
            subscribers = [
                actor
                for subs in self.registry._subscribers.values()
                for actor in subs.values()
            ]
            self.assertEqual(len(subscribers), 1)
            self.assertTrue(subscribers[0].connection_id.startswith("aw_"))

            # The sibling session remains fully functional.
            alice_two.send_text(
                json.dumps(valid_frame(epoch=EPOCH_1, clock=2, display_name="AliceTwo"))
            )
            event = self.expect_event(alice_two)
            self.assertEqual(event["participant"]["display_name"], "AliceTwo")

        self.wait_until(
            lambda: self.runtime.connections == {} and self.registry_maps_clean()
        )
        self.assert_registry_clean()

    def test_live_downgrade_stops_delivery_and_evicts_entry(self):
        self.runtime.revalidate_seconds = 0.05
        with self.connect("alice-1", NOTE_1) as alice_ws:
            self.expect_snapshot(alice_ws)
            with self.connect("bob-1", NOTE_1) as bob_ws:
                self.expect_snapshot(bob_ws)
                alice_ws.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="Alice"))
                )
                self.expect_event(alice_ws)
                self.expect_event(bob_ws)
                bob_ws.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_1, clock=2, display_name="Bob"))
                )
                self.expect_event(alice_ws)
                self.expect_event(bob_ws)
                self.assertEqual(self.registry.active_count(), 2)

                # Downgrade Alice to viewer; Bob's publish must evict Alice's
                # entry/subscription and deliver nothing to her.
                self.gate.grant("user-alice", NOTE_1, "viewer")
                bob_ws.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_1, clock=3, display_name="Bob"))
                )
                bob_event = self.expect_event(bob_ws)
                self.assertEqual(bob_event["participant"]["display_name"], "Bob")
                self.assertEqual(
                    alice_ws.receive_json(),
                    {"type": "error", "code": "unauthorized"},
                )
                with self.assertRaises(WebSocketDisconnect) as ctx:
                    alice_ws.receive_json()
                self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)
                self.assertEqual(self.registry.active_count(), 1)
                self.wait_until(
                    lambda: all(
                        actor.user_id == "user-bob"
                        for subs in self.registry._subscribers.values()
                        for actor in subs.values()
                    )
                )
                self.assertEqual(len(self.runtime.connections), 1)

    def test_live_session_revocation_stops_delivery_preserves_valid_sibling(self):
        self.runtime.revalidate_seconds = 0.05
        with self.connect("alice-1", NOTE_1) as alice_one:
            self.expect_snapshot(alice_one)
            with self.connect("alice-2", NOTE_1) as alice_two:
                self.expect_snapshot(alice_two)
                with self.connect("bob-1", NOTE_1) as bob_ws:
                    self.expect_snapshot(bob_ws)
                    alice_one.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="Alice"))
                    )
                    for socket in (alice_one, alice_two, bob_ws):
                        self.expect_event(socket)

                    self.gate.revoke_session("user-alice", "sess-alice-1")
                    bob_ws.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=2, display_name="Bob"))
                    )
                    bob_event = self.expect_event(bob_ws)
                    self.assertEqual(bob_event["participant"]["display_name"], "Bob")
                    sibling_event = self.expect_event(alice_two)
                    self.assertEqual(sibling_event["participant"]["display_name"], "Bob")
                    self.assertEqual(
                        alice_one.receive_json(),
                        {"type": "error", "code": "unauthorized"},
                    )
                    with self.assertRaises(WebSocketDisconnect) as ctx:
                        alice_one.receive_json()
                    self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)

                    # Sibling session for the same user remains valid and active.
                    self.wait_until(lambda: len(self.runtime.connections) == 2)
                    self.assertEqual(self.registry.active_count(), 1)
                    alice_two.send_text(
                        json.dumps(valid_frame(epoch=EPOCH_1, clock=3, display_name="AliceTwo"))
                    )
                    sibling_pub = self.expect_event(alice_two)
                    self.assertEqual(sibling_pub["participant"]["display_name"], "AliceTwo")
                    bob_recv = self.expect_event(bob_ws)
                    self.assertEqual(bob_recv["participant"]["display_name"], "AliceTwo")

    def test_runtime_deployment_flag_flip_closes_cleanly_without_awareness_frames(self):
        self.runtime.revalidate_seconds = 0.05
        with self.connect("alice-1", NOTE_1) as alice_ws:
            self.expect_snapshot(alice_ws)
            self.assertEqual(len(self.runtime.connections), 1)
            self.state["enabled"] = False
            with self.assertRaises(WebSocketDisconnect) as ctx:
                alice_ws.receive_json()
            self.assertEqual(ctx.exception.code, CLOSE_AWARENESS_DISABLED)
        self.wait_until(
            lambda: self.runtime.connections == {} and self.registry_maps_clean()
        )
        self.assert_registry_clean()

    def test_module_never_acquires_policy_lock_and_default_gate_is_read_only(self):
        module_path = (
            pathlib.Path(__file__).resolve().parent.parent
            / "app"
            / "collaboration_awareness_ws.py"
        )
        source = module_path.read_text(encoding="utf-8")
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                names = {alias.name for alias in node.names}
                self.assertNotIn("POLICY_LOCK", names)
        self.assertNotIn("pg_advisory_xact_lock", source)
        self.assertNotIn("pg_advisory_xact_lock_shared", source)
        self.assertNotIn("mutation(", source)
        self.assertNotIn("AwarenessPreference", source)
        self.assertNotIn("validate_awareness_frame", source)
        self.assertNotIn("pickle", source)
        self.assertFalse(awareness_ws.deployment_enabled())
        self.assertEqual(awareness_ws.CLOSE_AWARENESS_DISABLED, 4403)
        self.assertEqual(awareness_ws.CLOSE_POLICY_VIOLATION, 1008)
        self.assertEqual(awareness_ws.CLOSE_INTERNAL_ERROR, 1011)

    def test_default_live_gate_reads_only_without_policy_lock(self):
        statements: list[str] = []

        class FakeResult:
            def __init__(self, row=None):
                self._row = row

            def fetchone(self):
                return self._row

            def fetchall(self):
                return []

        class FakeConn:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def execute(self, sql, args=None):
                statements.append(sql)
                if "FROM sessions s JOIN app_users u" in sql:
                    return FakeResult({"user_id": "user-alice"})
                if "SELECT 1 FROM notes WHERE id=%s AND workspace_id=%s" in sql:
                    return FakeResult({"exists": 1})
                if "FROM collaboration_documents" in sql:
                    return FakeResult({"epoch": EPOCH_1})
                if "FROM user_awareness_preferences" in sql:
                    return FakeResult({"opt_out": False})
                return FakeResult(None)

        gate = awareness_ws.LiveAwarenessGate()
        with patch.object(awareness_ws, "db", lambda: FakeConn()):
            before = len(statements)
            self.assertIsNone(gate.resolve("synthetic-cookie", None, NOTE_1))
            self.assertIsNone(
                gate.resolve("synthetic-cookie", WORKSPACE_UPPER, NOTE_1)
            )
            self.assertEqual(len(statements), before)
            identity = gate.resolve("synthetic-cookie", WORKSPACE, NOTE_1)
            self.assertIsNone(identity)
            decision = gate.authorize(
                AuthorizationRequest(
                    tenant_id=awareness_ws.TENANT_ID,
                    workspace_id=WORKSPACE,
                    note_id=NOTE_1,
                    epoch=EPOCH_1,
                    user_id="user-alice",
                    session_id="a" * 64,
                    connection_id="aw_test",
                    action="publish",
                )
            )
            self.assertFalse(decision.allowed)
        self.assertTrue(statements)
        self.assertTrue(
            any(
                "SELECT 1 FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted"
                in sql
                for sql in statements
            )
        )
        self.assertFalse(
            any("SELECT workspace_id FROM workspace_members" in sql for sql in statements)
        )
        for sql in statements:
            self.assertNotIn("pg_advisory_xact_lock", sql)
            self.assertNotIn("INSERT ", sql.upper())
            self.assertNotIn("UPDATE ", sql.upper())
            self.assertNotIn("DELETE ", sql.upper())


class MockSocket:
    """Deterministic in-process WebSocket ASGI peer for concurrency tests."""

    def __init__(self, cookie: str) -> None:
        self.headers = Headers({"origin": ORIGIN, "host": HOST})
        self.cookies = {"__Host-wiki": cookie}
        self.scope = {"subprotocols": [AWARENESS_PROTOCOL]}
        self.query_params = QueryParams({"workspace": WORKSPACE})
        self.incoming: asyncio.Queue = asyncio.Queue()
        self.outgoing: asyncio.Queue = asyncio.Queue()
        self.accepted = False
        self.accepted_subprotocol = None
        self.closed_code = None
        self.block_snapshot = False
        self.snapshot_started: asyncio.Event | None = None
        self.snapshot_release: asyncio.Event | None = None

    async def accept(self, subprotocol: str | None = None) -> None:
        self.accepted = True
        self.accepted_subprotocol = subprotocol

    async def receive(self) -> dict:
        return await self.incoming.get()

    async def send_json(self, payload: dict) -> None:
        if self.block_snapshot and payload.get("type") == "awareness_snapshot":
            self.block_snapshot = False
            if self.snapshot_started is not None:
                self.snapshot_started.set()
            if self.snapshot_release is not None:
                await self.snapshot_release.wait()
        await self.outgoing.put(payload)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed_code = code
        await self.outgoing.put({"type": "_close", "code": code})

    def send_text(self, text: str) -> None:
        self.incoming.put_nowait({"type": "websocket.receive", "text": text})

    def disconnect(self) -> None:
        self.incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})

    async def recv_json(self, timeout: float = 1.0) -> dict:
        message = await asyncio.wait_for(self.outgoing.get(), timeout=timeout)
        if message.get("type") == "_close":
            raise WebSocketDisconnect(code=message["code"])
        return message


class _SingleRow:
    def __init__(self, row=None) -> None:
        self.row = row

    def fetchone(self):
        return self.row


class _StoreConn:
    def __init__(self, store: dict) -> None:
        self.store = store

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql: str, args=None):
        if "INSERT INTO user_awareness_preferences" in sql:
            self.store["opt_out"] = args[1]
            return _SingleRow()
        if "SELECT opt_out" in sql:
            return _SingleRow({"opt_out": self.store["opt_out"]})
        return _SingleRow()


class AwarenessWebSocketConcurrencyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.previous_awareness_env = os.environ.pop("AWARENESS_ENABLED", None)
        self.gate = FakeGate()
        self.gate.add_session("alice-1", "user-alice", "sess-alice-1")
        self.gate.add_session("alice-2", "user-alice", "sess-alice-1b")
        self.gate.add_session("bob-1", "user-bob", "sess-bob-1")
        self.gate.add_session("bob-2", "user-bob", "sess-bob-2")
        self.gate.grant("user-alice", NOTE_1, "editor")
        self.gate.grant("user-alice", NOTE_2, "editor")
        self.gate.grant("user-bob", NOTE_1, "editor")
        self.gate.grant("user-bob", NOTE_2, "editor")
        self.state = {"enabled": True}
        self.mount_runtime(deployment_enabled_callback=lambda: self.state["enabled"])
        self.sockets: list[MockSocket] = []
        self.server_tasks: list[asyncio.Task] = []

    def mount_runtime(self, deployment_enabled_callback=None):
        self.app = FastAPI()
        self.runtime = create_awareness_runtime(
            gate=self.gate,
            deployment_enabled_callback=deployment_enabled_callback,
            revalidate_seconds=30.0,
            send_timeout=2.0,
        )
        self.registry = self.runtime.registry
        register_awareness_ws(self.app, ORIGIN, runtime=self.runtime)
        self.endpoint = next(
            route.endpoint
            for route in self.app.routes
            if getattr(route, "path", None) == "/api/notes/{note_id}/awareness/ws"
        )

    async def asyncTearDown(self) -> None:
        for socket in self.sockets:
            if socket.closed_code is None:
                socket.disconnect()
        for task in self.server_tasks:
            if not task.done():
                try:
                    await asyncio.wait_for(task, timeout=1.0)
                except Exception:
                    task.cancel()
        if self.server_tasks:
            await asyncio.gather(*self.server_tasks, return_exceptions=True)
        for task in list(self.runtime._tasks):
            if not task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=1.0)
                except Exception:
                    pass
        if self.previous_awareness_env is None:
            os.environ.pop("AWARENESS_ENABLED", None)
        else:
            os.environ["AWARENESS_ENABLED"] = self.previous_awareness_env

    async def wait_until(self, predicate, timeout: float = 2.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            await asyncio.sleep(0.005)
        self.fail("condition was not satisfied before timeout")

    async def connect(
        self,
        cookie: str,
        note_id: str = NOTE_1,
        *,
        socket: MockSocket | None = None,
    ):
        socket = socket if socket is not None else MockSocket(cookie)
        task = asyncio.create_task(self.endpoint(socket, note_id))
        self.sockets.append(socket)
        self.server_tasks.append(task)
        return socket, task

    async def connect_and_snapshot(self, cookie: str, note_id: str = NOTE_1):
        socket, task = await self.connect(cookie, note_id)
        snapshot = await socket.recv_json(timeout=1.0)
        self.assertEqual(snapshot["type"], "awareness_snapshot")
        return socket, task, snapshot

    def assert_registry_clean(self, *, allow_consents: bool = False) -> None:
        self.assertEqual(self.registry._entries, {})
        self.assertEqual(self.registry._subscribers, {})
        self.assertEqual(self.registry._doc_seq, {})
        self.assertEqual(self.registry._conn_rates, {})
        self.assertEqual(self.registry._user_rates, {})
        self.assertEqual(self.registry._doc_rates, {})
        self.assertEqual(self.registry._tenant_rates, {})
        if not allow_consents:
            self.assertEqual(self.registry._consents, {})

    def register_settings(self, user_id: str):
        scope = SimpleNamespace(
            principal=SimpleNamespace(user_id=user_id), authenticate=lambda c: None
        )
        awareness_api.register_awareness_api(
            self.app,
            lambda: {"scope": scope},
            lambda: {"scope": scope},
            registry=self.registry,
        )
        store = {"opt_out": False}

        @contextlib.contextmanager
        def fake_mutation(_scope, _admin=False):
            try:
                yield _StoreConn(store)
            finally:
                self.gate.set_opt_out(user_id, bool(store["opt_out"]))

        return store, fake_mutation

    async def test_settings_put_reconciles_siblings_two_docs_and_quick_reenable(self):
        store, fake_mutation = self.register_settings("user-alice")
        alice1, _, _ = await self.connect_and_snapshot("alice-1", NOTE_1)
        alice2, _, _ = await self.connect_and_snapshot("alice-2", NOTE_2)
        bob1, _, _ = await self.connect_and_snapshot("bob-1", NOTE_1)
        bob2, _, _ = await self.connect_and_snapshot("bob-2", NOTE_2)

        alice1.send_text(
            json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="Alice"))
        )
        self.assertEqual((await alice1.recv_json())["type"], "awareness_event")
        self.assertEqual((await bob1.recv_json())["type"], "awareness_event")
        alice2.send_text(
            json.dumps(valid_frame(epoch=EPOCH_2, clock=2, display_name="AliceDoc2"))
        )
        self.assertEqual((await alice2.recv_json())["type"], "awareness_event")
        self.assertEqual((await bob2.recv_json())["type"], "awareness_event")
        self.assertEqual(self.registry.active_count(), 2)

        transport = httpx.ASGITransport(app=self.app)
        async with httpx.AsyncClient(transport=transport, base_url=ORIGIN) as client:
            with (
                patch.object(awareness_api, "mutation", fake_mutation),
                patch.object(awareness_api, "db", lambda: _StoreConn(store)),
            ):
                opted_out = await client.put(
                    "/api/settings/awareness", json={"opt_out": True}
                )
                self.assertEqual(opted_out.status_code, 200)
                self.assertTrue(opted_out.json()["opt_out"])

                # Committed opt-out purges all tabs/documents and refreshes
                # subscribed peers immediately from the purge result.
                removal_1 = await bob1.recv_json(timeout=1.0)
                removal_2 = await bob2.recv_json(timeout=1.0)
                self.assertEqual(removal_1["type"], "awareness_snapshot")
                self.assertEqual(removal_1["participants"], [])
                self.assertEqual(removal_2["type"], "awareness_snapshot")
                self.assertEqual(removal_2["participants"], [])
                await self.wait_until(
                    lambda: self.registry.active_count() == 0
                    and all(
                        record.opt_out
                        for record in self.runtime.connections.values()
                        if record.actor.user_id == "user-alice"
                    )
                )
                self.assertTrue(alice1.outgoing.empty())
                self.assertTrue(alice2.outgoing.empty())

                # Rapid OFF -> ON before the next poll must resubscribe both
                # idle sibling sockets and preserve their independent docs.
                back_on = await client.put(
                    "/api/settings/awareness", json={"opt_out": False}
                )
                self.assertEqual(back_on.status_code, 200)
                self.assertFalse(back_on.json()["opt_out"])
                resub_1 = await alice1.recv_json(timeout=1.0)
                resub_2 = await alice2.recv_json(timeout=1.0)
                self.assertEqual(resub_1["type"], "awareness_snapshot")
                self.assertEqual(resub_2["type"], "awareness_snapshot")
                await self.wait_until(
                    lambda: all(
                        any(
                            actor.user_id == "user-alice"
                            and actor.connection_id == record.connection_id
                            for subs in self.registry._subscribers.values()
                            for actor in subs.values()
                        )
                        for record in self.runtime.connections.values()
                        if record.actor.user_id == "user-alice"
                    )
                )

                bob1.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_1, clock=3, display_name="Bob1"))
                )
                event1 = await alice1.recv_json(timeout=1.0)
                self.assertEqual(event1["type"], "awareness_event")
                self.assertEqual(event1["participant"]["display_name"], "Bob1")
                await bob1.recv_json(timeout=1.0)

                bob2.send_text(
                    json.dumps(valid_frame(epoch=EPOCH_2, clock=4, display_name="Bob2"))
                )
                event2 = await alice2.recv_json(timeout=1.0)
                self.assertEqual(event2["type"], "awareness_event")
                self.assertEqual(event2["participant"]["display_name"], "Bob2")
                await bob2.recv_json(timeout=1.0)

    @contextlib.asynccontextmanager
    async def alice_settings(self):
        store, fake_mutation = self.register_settings("user-alice")
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN
        ) as client:
            async def update(opt_out):
                response = await client.put(
                    "/api/settings/awareness", json={"opt_out": opt_out}
                )
                self.assertEqual(response.status_code, 200)
                self.assertIs(response.json()["opt_out"], opt_out)
                return response.json()

            with (
                patch.object(awareness_api, "mutation", fake_mutation),
                patch.object(awareness_api, "db", lambda: _StoreConn(store)),
            ):
                yield update

    async def test_default_off_runtime_tracks_settings_through_live_subscription(self):
        with awareness_env(None):
            self.mount_runtime()
            async with (
                self.alice_settings() as update,
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN
                ) as client,
            ):
                async def check_flag(enabled):
                    settings = await update(False)
                    read = await client.get("/api/settings/awareness")
                    self.assertIs(settings["deployment_enabled"], enabled)
                    self.assertIs(read.json()["deployment_enabled"], enabled)
                    self.assertIs(self.runtime.is_enabled(), enabled)
                    self.assertIs(self.registry.enabled, enabled)
                    self.assertIs(self.registry.config.enabled, enabled)

                await check_flag(False)
                os.environ["AWARENESS_ENABLED"] = "1"
                alice, task, snapshot = await self.connect_and_snapshot("alice-1")
                self.assertEqual(snapshot["seq"], 0)
                await check_flag(True)
                alice.send_text(json.dumps(valid_frame()))
                self.assertEqual((await alice.recv_json())["action"], "upsert")

                os.environ["AWARENESS_ENABLED"] = "0"
                await check_flag(False)
                alice.send_text(json.dumps(valid_frame(clock=2)))
                await asyncio.wait_for(task, 1)
                self.assertEqual(alice.closed_code, CLOSE_AWARENESS_DISABLED)
                self.assertEqual(alice.outgoing.get_nowait()["type"], "_close")
                rejected, task = await self.connect("alice-1")
                await asyncio.wait_for(task, 1)
                self.assertFalse(rejected.accepted)
                self.assertEqual(rejected.closed_code, CLOSE_AWARENESS_DISABLED)
                self.assert_registry_clean()

    async def test_duplicate_workspace_headers_rejected_before_accept(self):
        socket = MockSocket("alice-1")
        socket.headers = Headers(
            raw=[
                (b"origin", ORIGIN.encode()),
                (b"host", HOST.encode()),
                (b"x-workspace-id", WORKSPACE.encode()),
                (b"x-workspace-id", WORKSPACE.encode()),
            ]
        )
        socket.query_params = QueryParams()
        before = self.gate.resolve_calls
        socket, task = await self.connect("alice-1", socket=socket)
        await asyncio.wait_for(task, 1)
        self.assertFalse(socket.accepted)
        self.assertEqual(socket.closed_code, CLOSE_POLICY_VIOLATION)
        self.assertEqual(self.gate.resolve_calls, before)
        self.assertEqual(self.runtime.connections, {})
        self.assert_registry_clean()

    async def test_prepared_join_snapshot_excludes_purged_participant(self):
        alice, _, _ = await self.connect_and_snapshot("alice-1")
        alice.send_text(json.dumps(valid_frame(display_name="Stale")))
        await alice.recv_json()
        prepared = asyncio.Event()
        release = asyncio.Event()
        send = self.runtime._send_frame

        async def delay(record, payload, **kwargs):
            if record.actor.user_id == "user-bob" and not prepared.is_set():
                self.assertEqual(payload["participants"][0]["display_name"], "Stale")
                prepared.set()
                await release.wait()
            return await send(record, payload, **kwargs)

        with patch.object(self.runtime, "_send_frame", delay):
            bob, _ = await self.connect("bob-1")
            try:
                await asyncio.wait_for(prepared.wait(), 1)
                async with self.alice_settings() as update:
                    await update(True)
            finally:
                release.set()
            snapshot = await bob.recv_json()
            self.assertEqual(snapshot["type"], "awareness_snapshot")
            self.assertEqual(snapshot["participants"], [])

    async def test_final_send_boundary_drops_stale_queued_upsert_after_opt_out(self):
        await self.check_queued_upsert(reenable_before_send=False)

    async def test_queued_upsert_dropped_across_opt_out_and_immediate_reenable(self):
        await self.check_queued_upsert(reenable_before_send=True)

    async def check_queued_upsert(self, *, reenable_before_send):
        alice, _, _ = await self.connect_and_snapshot("alice-1")
        bob, _, _ = await self.connect_and_snapshot("bob-1")
        recipient = next(r for r in self.runtime.connections.values() if r.socket is bob)
        async with self.alice_settings() as update:
            async with recipient.send_lock:
                alice.send_text(json.dumps(valid_frame(display_name="Stale")))
                own = await alice.recv_json()
                self.assertEqual(own["participant"]["display_name"], "Stale")
                await update(True)
                if reenable_before_send:
                    await update(False)
            removal = await bob.recv_json()
            self.assertEqual(removal["type"], "awareness_snapshot")
            self.assertEqual(removal["participants"], [])
            if not reenable_before_send:
                await update(False)
        self.assertEqual((await alice.recv_json())["type"], "awareness_snapshot")
        alice.send_text(json.dumps(valid_frame(clock=2, display_name="Fresh")))
        self.assertEqual((await bob.recv_json())["participant"]["display_name"], "Fresh")

    async def test_last_subscriber_rejoins_pruned_room_at_zero(self):
        alice, _, _ = await self.connect_and_snapshot("alice-1")
        record = next(iter(self.runtime.connections.values()))
        alice.send_text(json.dumps(valid_frame()))
        old_epoch = record.subscription_epoch
        old_event = await alice.recv_json()
        self.assertEqual(old_event["seq"], 1)
        async with self.alice_settings() as update:
            await update(True)
            await self.wait_until(lambda: record.opt_out)
            self.assertEqual(self.registry._doc_seq, {})
            await update(False)
        snapshot = await alice.recv_json()
        self.assertEqual(snapshot["type"], "awareness_snapshot")
        self.assertEqual(snapshot["seq"], 0)
        alice.send_text(json.dumps(valid_frame(clock=2)))
        event = await alice.recv_json()
        self.assertEqual(event["type"], "awareness_event")
        self.assertEqual(event["seq"], 1)
        # The sequence is reused. Even a matching live handle cannot bypass
        # the old subscription epoch at the final send boundary.
        for delta in (old_event, event):
            self.assertIsNone(
                self.runtime._current_frame(
                    record, delta, record, record.actor.document_key, old_epoch
                )
            )
        self.assertIsNone(alice.closed_code)

    async def test_unrelated_disconnect_during_publish_only_drops_raced_frame(self):
        alice, _, _ = await self.connect_and_snapshot("alice-1")
        bob, bob_task, _ = await self.connect_and_snapshot("bob-1", NOTE_2)
        alice.send_text(json.dumps(valid_frame()))
        self.assertEqual((await alice.recv_json())["seq"], 1)
        entered = threading.Event()
        release = threading.Event()
        authorize = self.registry._authorizer
        calls = 0

        def pause_recheck(request):
            nonlocal calls
            if request.note_id == NOTE_1 and request.action == "publish":
                calls += 1
                if calls == 2:  # Participant recheck after publisher authorization.
                    entered.set()
                    release.wait(3)
            return authorize(request)

        with patch.object(self.registry, "_authorizer", pause_recheck):
            alice.send_text(json.dumps(valid_frame(clock=2, display_name="Raced")))
            try:
                await self.wait_until(entered.is_set)
                bob.disconnect()
                await asyncio.wait_for(bob_task, 1)
            finally:
                release.set()
            alice.send_text(json.dumps(valid_frame(clock=3, display_name="Fresh")))
            event = await alice.recv_json()
            self.assertEqual(event["type"], "awareness_event")
            self.assertEqual(event["seq"], 2)
            self.assertEqual(event["participant"]["display_name"], "Fresh")
            self.assertIsNone(alice.closed_code)

    async def test_cancelled_socket_scope_still_completes_disconnect_cleanup(self):
        alice, _, _ = await self.connect_and_snapshot("alice-1")
        alice.send_text(json.dumps(valid_frame()))
        await alice.recv_json()
        record = next(iter(self.runtime.connections.values()))
        to_thread = asyncio.to_thread

        async def delayed_dispatch(function, *args):
            # Let cancellation reach the waiter before the worker starts.
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            return await to_thread(function, *args)

        with patch.object(asyncio, "to_thread", delayed_dispatch), CancelScope() as scope:
            scope.cancel()
            await self.runtime.terminate(record.connection_id)
        self.assert_registry_clean()

    async def test_delayed_refresh_concurrent_with_terminate_leaves_no_orphans(self):
        alice, server_task, _ = await self.connect_and_snapshot("alice-1", NOTE_1)
        record = next(iter(self.runtime.connections.values()))
        await asyncio.to_thread(self.registry.unsubscribe, record.connection_id)
        record.subscribed = False
        self.assertEqual(self.registry._subscribers, {})
        entered = threading.Event()
        release = threading.Event()

        def delayed_check(identity):
            if identity.user_id == "user-alice" and not entered.is_set():
                entered.set()
                release.wait(3)

        self.gate.check_hook = delayed_check
        alice.send_text(json.dumps(valid_frame(epoch=EPOCH_1, clock=1)))
        await self.wait_until(entered.is_set)
        self.assertTrue(record.registry_lock.locked())
        terminator = asyncio.create_task(
            self.runtime.terminate(record.connection_id, close_code=CLOSE_POLICY_VIOLATION)
        )
        await self.wait_until(
            lambda: record.closing and record.connection_id not in self.runtime.connections
        )
        self.assertFalse(terminator.done())
        release.set()
        await asyncio.wait_for(terminator, timeout=1.0)
        await asyncio.wait_for(server_task, timeout=1.0)
        self.assertEqual(self.runtime.connections, {})
        self.assertEqual(self.runtime._doc_gates, {})
        self.assertEqual(self.runtime._tasks, set())
        self.assert_registry_clean()

    async def test_concurrent_join_snapshot_first_and_in_sequence_deltas(self):
        alice, _, snap = await self.connect_and_snapshot("alice-1", NOTE_1)
        self.assertEqual(snap["seq"], 0)
        bob_socket = MockSocket("bob-1")
        bob_socket.block_snapshot = True
        bob_socket.snapshot_started = asyncio.Event()
        bob_socket.snapshot_release = asyncio.Event()
        bob_task = asyncio.create_task(self.endpoint(bob_socket, NOTE_1))
        self.sockets.append(bob_socket)
        self.server_tasks.append(bob_task)
        await asyncio.wait_for(bob_socket.snapshot_started.wait(), timeout=1.0)

        alice.send_text(
            json.dumps(valid_frame(epoch=EPOCH_1, clock=1, display_name="First"))
        )
        alice.send_text(
            json.dumps(valid_frame(epoch=EPOCH_1, clock=2, display_name="Second"))
        )
        doc_gate = next(iter(self.runtime._doc_gates.values()))
        await self.wait_until(lambda: doc_gate.refs >= 2)
        bob_socket.snapshot_release.set()

        bob_frames = [
            await bob_socket.recv_json(timeout=1.0) for _ in range(3)
        ]
        self.assertEqual(
            [frame["type"] for frame in bob_frames],
            ["awareness_snapshot", "awareness_event", "awareness_event"],
        )
        self.assertEqual([frame["seq"] for frame in bob_frames], [0, 1, 2])
        self.assertEqual(
            [frame["participant"]["display_name"] for frame in bob_frames[1:]],
            ["First", "Second"],
        )
        alice_frames = [
            await alice.recv_json(timeout=1.0) for _ in range(2)
        ]
        self.assertEqual([frame["seq"] for frame in alice_frames], [1, 2])


if __name__ == "__main__":
    unittest.main()
