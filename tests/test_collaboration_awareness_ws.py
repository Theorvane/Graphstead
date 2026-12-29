"""Offline in-process ASGI tests for the default-OFF awareness WebSocket gate.

Tracking: Graphstead issue #46 (parent C2 #25). Uses synthetic ``.invalid``
fixtures only: zero Docker containers, zero PostgreSQL/S3/Neo4j/network calls,
and zero deployment enablement.
"""
from __future__ import annotations

import ast
import json
import pathlib
import threading
import time
import unittest
from unittest.mock import patch
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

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
    register_awareness_ws,
)

ORIGIN = "https://example.invalid"
HOST = "example.invalid"
WORKSPACE = "00000000-0000-4000-8000-000000000010"
NOTE_1 = "00000000-0000-4000-8000-000000000101"
NOTE_2 = "00000000-0000-4000-8000-000000000102"
NOTE_MISSING = "00000000-0000-4000-8000-000000000999"
EPOCH_1 = "00000000-0000-4000-8000-000000001001"
EPOCH_2 = "00000000-0000-4000-8000-000000001002"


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
            if workspace_header is not None:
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
        self.assertFalse(awareness_ws.deployment_enabled())
        self.assertFalse(awareness_ws.DEPLOYMENT_ENABLED)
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
        path = overrides.pop("path", f"/api/notes/{note_id}/awareness/ws")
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

    def expect_error_and_close(self, socket, code: str) -> None:
        message = socket.receive_json()
        self.assertEqual(message, {"type": "error", "code": code})
        with self.assertRaises(WebSocketDisconnect) as ctx:
            socket.receive_json()
        self.assertEqual(ctx.exception.code, CLOSE_POLICY_VIOLATION)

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
                    bob_event = self.expect_event(bob_ws)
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
                    bob_receive = self.expect_event(bob_ws)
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
                self.wait_until(lambda: self.runtime.connections == {})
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

        self.wait_until(lambda: self.runtime.connections == {})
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
        self.wait_until(lambda: self.runtime.connections == {})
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
                if "SELECT workspace_id FROM workspace_members" in sql:
                    return FakeResult({"workspace_id": WORKSPACE})
                if "FROM collaboration_documents" in sql:
                    return FakeResult({"epoch": EPOCH_1})
                if "FROM user_awareness_preferences" in sql:
                    return FakeResult({"opt_out": False})
                return FakeResult(None)

        gate = awareness_ws.LiveAwarenessGate()
        with patch.object(awareness_ws, "db", lambda: FakeConn()):
            identity = gate.resolve("synthetic-cookie", None, NOTE_1)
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
        for sql in statements:
            self.assertNotIn("pg_advisory_xact_lock", sql)
            self.assertNotIn("INSERT ", sql.upper())
            self.assertNotIn("UPDATE ", sql.upper())
            self.assertNotIn("DELETE ", sql.upper())


if __name__ == "__main__":
    unittest.main()
