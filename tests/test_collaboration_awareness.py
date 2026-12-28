"""Unit, negative, and adversarial tests for the default-OFF ephemeral awareness contract.

Tracking: Graphstead issue #46 (parent C2 #25).
Runs purely in-memory with synthetic `.invalid` fixtures: zero Docker containers,
zero database/S3/Neo4j calls, zero live network/provider calls.
"""

from __future__ import annotations

import ast
import asyncio
import json
import pathlib
import pickle
import unittest
from unittest.mock import patch
import uuid

from app.collaboration_awareness import (
    AWARENESS_PROTOCOL,
    AWARENESS_SCHEMA_VERSION,
    HANDLE_PREFIX,
    MAX_CRDT_CLIENT_ID,
    MAX_CRDT_CLOCK,
    MAX_FRAME_BYTES,
    PERSISTENCE_MODE,
    SAFE_PALETTE,
    AwarenessActor,
    AwarenessConfig,
    AwarenessError,
    AuthorizationDecision,
    AuthorizationRequest,
    DocumentKey,
    EphemeralAwarenessRegistry,
    validate_awareness_frame,
)


TENANT_A = "tenant-synthetic-a"
TENANT_B = "tenant-synthetic-b"
WS_1 = "00000000-0000-4000-8000-000000000010"
WS_2 = "00000000-0000-4000-8000-000000000020"
NOTE_1 = "00000000-0000-4000-8000-000000000101"
NOTE_2 = "00000000-0000-4000-8000-000000000102"
NOTE_HIDDEN = "00000000-0000-4000-8000-000000000999"
NOTE_MISSING = "00000000-0000-4000-8000-000000000888"
EPOCH_1 = "00000000-0000-4000-8000-000000001001"
EPOCH_2 = "00000000-0000-4000-8000-000000001002"


class FakeClock:
    def __init__(self, initial: float = 1000.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class PolicyFixture:
    """In-memory programmable live authorization policy for deterministic tests."""

    def __init__(self) -> None:
        self.access_version = 1
        self.grants: dict[tuple[str, str, str, str], tuple[str, bool]] = {}
        self.active_sessions: set[tuple[str, str]] = set()
        self.calls: list[AuthorizationRequest] = []
        self.hook = None

    def grant(
        self,
        tenant_id: str,
        workspace_id: str,
        note_id: str,
        user_id: str,
        session_id: str,
        *,
        role: str = "editor",
        can_write: bool | None = None,
    ) -> None:
        writable = (role in ("owner", "editor")) if can_write is None else can_write
        self.grants[(tenant_id, workspace_id, note_id, user_id)] = (role, writable)
        self.active_sessions.add((user_id, session_id))

    def revoke_note(self, tenant_id: str, workspace_id: str, note_id: str, user_id: str) -> None:
        self.grants.pop((tenant_id, workspace_id, note_id, user_id), None)
        self.access_version += 1

    def downgrade_to_viewer(
        self,
        tenant_id: str,
        workspace_id: str,
        note_id: str,
        user_id: str,
        *,
        buggy_can_write: bool = False,
    ) -> None:
        self.grants[(tenant_id, workspace_id, note_id, user_id)] = ("viewer", buggy_can_write)
        self.access_version += 1

    def revoke_session(self, user_id: str, session_id: str) -> None:
        self.active_sessions.discard((user_id, session_id))
        self.access_version += 1

    def revoke_all_sessions(self, user_id: str) -> None:
        self.active_sessions = {pair for pair in self.active_sessions if pair[0] != user_id}
        self.access_version += 1

    def __call__(self, req: AuthorizationRequest) -> AuthorizationDecision:
        self.calls.append(req)
        if self.hook is not None:
            result = self.hook(req)
            if result is not None:
                return result
        if (req.user_id, req.session_id) not in self.active_sessions:
            return AuthorizationDecision(allowed=False, session_active=False, access_version=self.access_version)
        grant = self.grants.get((req.tenant_id, req.workspace_id, req.note_id, req.user_id))
        if grant is None:
            return AuthorizationDecision(allowed=False, session_active=True, access_version=self.access_version)
        role, can_write = grant
        return AuthorizationDecision(
            allowed=True,
            can_read=True,
            can_write=can_write,
            role=role,
            session_active=True,
            access_version=self.access_version,
        )


def make_actor(
    *,
    tenant_id: str = TENANT_A,
    workspace_id: str = WS_1,
    note_id: str = NOTE_1,
    epoch: str = EPOCH_1,
    user_id: str = "user-alice",
    session_id: str = "sess-alice-1",
    connection_id: str = "conn-alice-tab1",
) -> AwarenessActor:
    return AwarenessActor(
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        note_id=note_id,
        epoch=epoch,
        user_id=user_id,
        session_id=session_id,
        connection_id=connection_id,
    )


def valid_frame(
    *,
    epoch: str = EPOCH_1,
    state: str = "active",
    root: str = "body",
    client: int = 101,
    clock: int = 12,
    assoc: int = -1,
    include_selection: bool = True,
) -> dict:
    if state == "clear":
        return {"type": "awareness", "version": 1, "epoch": epoch, "state": "clear"}
    frame: dict = {"type": "awareness", "version": 1, "epoch": epoch, "state": "active"}
    if include_selection:
        frame["selection"] = {
            "root": root,
            "anchor": {"kind": "item", "client": client, "clock": clock, "assoc": assoc},
            "head": {"kind": "item", "client": client, "clock": clock + 2, "assoc": 0},
        }
    return frame


class DefaultOffTests(unittest.TestCase):
    def test_defaults_are_strictly_disabled(self):
        cfg = AwarenessConfig()
        self.assertFalse(cfg.enabled)
        self.assertFalse(cfg.viewer_can_read_presence)
        self.assertEqual(AWARENESS_PROTOCOL, "graphstead-awareness-v1")
        self.assertEqual(AWARENESS_SCHEMA_VERSION, 1)

    def test_non_bool_enabled_rejected(self):
        for bad in (1, 0, "true", "1", None):
            with self.assertRaises(ValueError):
                AwarenessConfig(enabled=bad)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                AwarenessConfig(viewer_can_read_presence=bad)  # type: ignore[arg-type]

    def test_disabled_registry_fails_closed_without_invoking_authorizer(self):
        policy = PolicyFixture()
        actor = make_actor()
        policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="owner")
        registry = EphemeralAwarenessRegistry(policy)
        self.assertFalse(registry.enabled)

        for op in (
            lambda: registry.opt_in(actor, consent_granted=True),
            lambda: registry.subscribe(actor),
            lambda: registry.publish(actor, valid_frame()),
            lambda: registry.read_snapshot(actor),
            lambda: registry.fanout_snapshot(actor.document_key),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "awareness_disabled")

        self.assertEqual(policy.calls, [])

        # Cleanup hooks still succeed when disabled so revocation never fails.
        self.assertEqual(registry.opt_out(actor).purged_consents, 0)
        self.assertEqual(registry.on_disconnect(actor.connection_id).purged_connections, ())
        self.assertEqual(registry.on_logout(actor.user_id, actor.session_id).purged_connections, ())
        self.assertEqual(registry.on_password_change(actor.user_id).purged_connections, ())
        self.assertEqual(registry.on_access_revoked(user_id=actor.user_id).purged_connections, ())
        self.assertEqual(registry.purge_all().purged_connections, ())


class WireSchemaValidationTests(unittest.TestCase):
    def test_accepts_valid_active_clear_and_sentinel_frames(self):
        parsed_body = validate_awareness_frame(valid_frame(root="body"), expected_epoch=EPOCH_1)
        self.assertEqual(parsed_body.version, 1)
        self.assertEqual(parsed_body.epoch, EPOCH_1)
        self.assertEqual(parsed_body.state, "active")
        self.assertIsNotNone(parsed_body.selection)
        assert parsed_body.selection is not None
        self.assertEqual(parsed_body.selection.root, "body")

        parsed_title = validate_awareness_frame(
            json.dumps(
                {
                    "type": "awareness",
                    "version": 1,
                    "epoch": EPOCH_1,
                    "state": "active",
                    "selection": {
                        "root": "title",
                        "anchor": {"kind": "start", "assoc": -1},
                        "head": {"kind": "end", "assoc": 0},
                    },
                }
            ).encode("utf-8"),
            expected_epoch=EPOCH_1,
        )
        assert parsed_title.selection is not None
        self.assertEqual(parsed_title.selection.root, "title")
        self.assertEqual(parsed_title.selection.anchor.kind, "start")
        self.assertEqual(parsed_title.selection.head.kind, "end")

        parsed_none_sel = validate_awareness_frame(
            {"type": "awareness", "version": 1, "epoch": EPOCH_1, "state": "active", "selection": None},
            expected_epoch=EPOCH_1,
        )
        self.assertIsNone(parsed_none_sel.selection)

        parsed_clear = validate_awareness_frame(valid_frame(state="clear"), expected_epoch=EPOCH_1)
        self.assertEqual(parsed_clear.state, "clear")
        self.assertIsNone(parsed_clear.selection)

    def test_rejects_arbitrary_json_keys_and_extra_fields(self):
        base = valid_frame()
        for extra_key in ("user_id", "email", "handle", "color", "role", "ip", "meta", "__proto__"):
            bad = dict(base)
            bad[extra_key] = "injected"
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(bad, expected_epoch=EPOCH_1)
            self.assertEqual(ctx.exception.code, "invalid_message")

        # Extra key inside selection or anchor.
        bad_sel = valid_frame()
        bad_sel["selection"]["extra"] = 1
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(bad_sel, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        bad_anchor = valid_frame()
        bad_anchor["selection"]["anchor"]["extra"] = 1
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(bad_anchor, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        # Clear frame must not carry selection.
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(
                {"type": "awareness", "version": 1, "epoch": EPOCH_1, "state": "clear", "selection": None},
                expected_epoch=EPOCH_1,
            )
        self.assertEqual(ctx.exception.code, "invalid_message")

    def test_rejects_duplicate_json_keys_nan_infinity_floats_and_booleans(self):
        dup = f'{{"type":"awareness","version":1,"version":1,"epoch":"{EPOCH_1}","state":"clear"}}'
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(dup, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        for bad_num in ("NaN", "Infinity", "-Infinity", "1.5"):
            raw = (
                f'{{"type":"awareness","version":1,"epoch":"{EPOCH_1}","state":"active",'
                f'"selection":{{"root":"body","anchor":{{"kind":"item","client":{bad_num},"clock":1,"assoc":0}},'
                f'"head":{{"kind":"item","client":1,"clock":1,"assoc":0}}}}}}'
            )
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(raw, expected_epoch=EPOCH_1)
            self.assertEqual(ctx.exception.code, "invalid_message")

        for bad_dict in (
            {"type": "awareness", "version": True, "epoch": EPOCH_1, "state": "clear"},
            valid_frame(client=float("nan")),  # type: ignore[arg-type]
            valid_frame(clock=float("inf")),  # type: ignore[arg-type]
            valid_frame(client=True),  # type: ignore[arg-type]
            valid_frame(clock=False),  # type: ignore[arg-type]
            valid_frame(assoc=False),  # type: ignore[arg-type]
        ):
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(bad_dict, expected_epoch=EPOCH_1)
            self.assertEqual(ctx.exception.code, "invalid_message")

    def test_rejects_invalid_relative_positions_roots_versions_and_epochs(self):
        for bad_frame in (
            valid_frame(client=-1),
            valid_frame(client=MAX_CRDT_CLIENT_ID + 1),
            valid_frame(clock=-1),
            valid_frame(clock=MAX_CRDT_CLOCK + 1),
            valid_frame(assoc=1),
            valid_frame(assoc=-2),
            valid_frame(root="hidden"),
            valid_frame(root="xml"),
            {
                "type": "awareness",
                "version": 1,
                "epoch": EPOCH_1,
                "state": "active",
                "selection": {
                    "root": "body",
                    "anchor": {"kind": "start", "client": 1, "clock": 1, "assoc": 0},
                    "head": {"kind": "end", "assoc": 0},
                },
            },
            {
                "type": "awareness",
                "version": 1,
                "epoch": EPOCH_1,
                "state": "active",
                "selection": {
                    "root": "body",
                    "anchor": {"kind": "offset", "assoc": 0},
                    "head": {"kind": "end", "assoc": 0},
                },
            },
        ):
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(bad_frame, expected_epoch=EPOCH_1)
            self.assertEqual(ctx.exception.code, "invalid_message")

        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(
                {"type": "awareness", "version": 2, "epoch": EPOCH_1, "state": "clear"},
                expected_epoch=EPOCH_1,
            )
        self.assertEqual(ctx.exception.code, "protocol_mismatch")

        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(valid_frame(epoch=EPOCH_2), expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "epoch_changed")

        # Non-canonical UUID forms rejected.
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(
                {"type": "awareness", "version": 1, "epoch": EPOCH_1.replace("-", ""), "state": "clear"},
                expected_epoch=EPOCH_1,
            )
        self.assertEqual(ctx.exception.code, "invalid_message")

    def test_enforces_payload_size_cap_utf8_and_depth(self):
        padded = (" " * (MAX_FRAME_BYTES + 1)) + json.dumps(valid_frame(state="clear"))
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(padded, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "capacity")

        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(padded.encode("utf-8"), expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "capacity")

        # Invalid UTF-8 bytes and lone surrogates rejected.
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(b"\xff\xfe", expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame('{"type":"awareness","bad":"\ud800"}', expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        # Deep nesting and lists rejected.
        deep: dict = {}
        cur = deep
        for _ in range(20):
            nxt: dict = {}
            cur["a"] = nxt
            cur = nxt
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(deep, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

        for non_obj in ([], "awareness", 42, None):
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(non_obj)  # type: ignore[arg-type]
            self.assertEqual(ctx.exception.code, "invalid_message")


class OpaqueIdentityAndConsentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.policy = PolicyFixture()
        self.registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True),
            clock=self.clock,
        )

    def test_opaque_handle_zero_leakage_and_cross_document_unlinkability(self):
        alice_doc1 = make_actor(
            note_id=NOTE_1,
            user_id="user-alice-secret-id",
            session_id="sess-secret-cookie-hash",
            connection_id="conn-ip-198-51-100-7",
        )
        alice_doc2 = make_actor(
            note_id=NOTE_2,
            user_id="user-alice-secret-id",
            session_id="sess-secret-cookie-hash",
            connection_id="conn-ip-198-51-100-7",
        )
        bob_doc1 = make_actor(
            note_id=NOTE_1,
            user_id="user-bob",
            session_id="sess-bob-1",
            connection_id="conn-bob-1",
        )
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice_doc1.user_id, alice_doc1.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, alice_doc2.user_id, alice_doc2.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob_doc1.user_id, bob_doc1.session_id, role="editor")

        self.registry.opt_in(alice_doc1, consent_granted=True)
        self.registry.opt_in(alice_doc2, consent_granted=True)
        self.registry.subscribe(bob_doc1)

        pub1 = self.registry.publish(alice_doc1, valid_frame(clock=10))
        pub1_again = self.registry.publish(alice_doc1, valid_frame(clock=15))
        pub2 = self.registry.publish(alice_doc2, valid_frame(clock=20))

        self.assertIsNotNone(pub1.handle)
        assert pub1.handle is not None and pub1_again.handle is not None and pub2.handle is not None
        self.assertTrue(pub1.handle.startswith(HANDLE_PREFIX))
        self.assertEqual(len(pub1.handle), len(HANDLE_PREFIX) + 32)
        # Same connection updating same doc retains its opaque handle.
        self.assertEqual(pub1.handle, pub1_again.handle)
        # Same user on another document receives an independent, unlinkable handle.
        self.assertNotEqual(pub1.handle, pub2.handle)

        # Disconnect + reconnect rotates handle.
        self.registry.on_disconnect(alice_doc1.connection_id)
        pub1_reconnected = self.registry.publish(alice_doc1, valid_frame(clock=25))
        self.assertNotEqual(pub1_reconnected.handle, pub1.handle)

        snap = self.registry.read_snapshot(bob_doc1)
        self.assertEqual(len(snap["participants"]), 1)
        p = snap["participants"][0]
        self.assertIn(p["color"], SAFE_PALETTE)
        self.assertNotIn("display_label", p)

        serialized = json.dumps({"snapshot": snap, "fanout": [d.payload for d in pub1.fanout.deliveries]})
        for private_value in (
            alice_doc1.user_id,
            alice_doc1.session_id,
            alice_doc1.connection_id,
            TENANT_A,
            WS_1,
            NOTE_1,
            "editor",
            "owner",
            "@",
        ):
            self.assertNotIn(private_value, serialized)

    def test_opt_in_consent_is_per_session_and_per_document_and_validates_display_label(self):
        alice_s1_d1 = make_actor(note_id=NOTE_1, session_id="sess-1", connection_id="c1")
        alice_s1_d2 = make_actor(note_id=NOTE_2, session_id="sess-1", connection_id="c2")
        alice_s2_d1 = make_actor(note_id=NOTE_1, session_id="sess-2", connection_id="c3")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice_s1_d1.user_id, "sess-1", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, alice_s1_d2.user_id, "sess-1", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice_s2_d1.user_id, "sess-2", role="editor")

        # Cannot publish before opting in.
        with self.assertRaises(AwarenessError) as ctx:
            self.registry.publish(alice_s1_d1, valid_frame())
        self.assertEqual(ctx.exception.code, "consent_required")

        # Explicit consent_granted=False rejected.
        with self.assertRaises(AwarenessError) as ctx:
            self.registry.opt_in(alice_s1_d1, consent_granted=False)
        self.assertEqual(ctx.exception.code, "consent_required")

        # Consented display label rejects email addresses, control chars, and oversized text.
        for bad_label in ("alice@example.invalid", "bad\nlabel", "", "   ", "x" * 33):
            with self.assertRaises(AwarenessError) as ctx:
                self.registry.opt_in(
                    alice_s1_d1,
                    consent_granted=True,
                    share_display_label=True,
                    display_label=bad_label,
                )
            self.assertEqual(ctx.exception.code, "invalid_message")

        # Opt-in on (sess-1, NOTE_1) with safe label works only for that session/doc.
        self.registry.opt_in(
            alice_s1_d1,
            consent_granted=True,
            share_display_label=True,
            display_label="Alice",
        )
        res = self.registry.publish(alice_s1_d1, valid_frame())
        assert res.participant is not None
        self.assertEqual(res.participant.display_label, "Alice")

        # Consent does NOT carry to NOTE_2 or sess-2.
        for other in (alice_s1_d2, alice_s2_d1):
            with self.assertRaises(AwarenessError) as ctx:
                self.registry.publish(other, valid_frame())
            self.assertEqual(ctx.exception.code, "consent_required")

        # opt_out removes consent and purges active presence immediately.
        purged = self.registry.opt_out(alice_s1_d1)
        self.assertEqual(purged.purged_consents, 1)
        self.assertEqual(self.registry.active_count(), 0)
        with self.assertRaises(AwarenessError) as ctx:
            self.registry.publish(alice_s1_d1, valid_frame())
        self.assertEqual(ctx.exception.code, "consent_required")

    def test_viewer_rbac_cannot_opt_in_publish_or_read_by_default(self):
        viewer = make_actor(user_id="user-viewer", session_id="sess-v", connection_id="conn-v")
        editor = make_actor(user_id="user-editor", session_id="sess-e", connection_id="conn-e")
        # Even if a buggy authorizer erroneously sets can_write=True on a viewer, fail closed!
        self.policy.grant(TENANT_A, WS_1, NOTE_1, viewer.user_id, viewer.session_id, role="viewer", can_write=True)
        self.policy.grant(TENANT_A, WS_1, NOTE_1, editor.user_id, editor.session_id, role="editor")

        self.registry.opt_in(editor, consent_granted=True)
        self.registry.publish(editor, valid_frame())

        for op in (
            lambda: self.registry.opt_in(viewer, consent_granted=True),
            lambda: self.registry.publish(viewer, valid_frame()),
            lambda: self.registry.subscribe(viewer),
            lambda: self.registry.read_snapshot(viewer),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "forbidden_viewer")

        # When viewer_can_read_presence=True is explicitly configured, viewer can read
        # but STILL cannot opt in or publish.
        read_enabled = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True, viewer_can_read_presence=True),
            clock=self.clock,
        )
        read_enabled.opt_in(editor, consent_granted=True)
        read_enabled.subscribe(viewer)
        pub = read_enabled.publish(editor, valid_frame())
        self.assertEqual(len(pub.fanout.deliveries), 1)
        self.assertEqual(pub.fanout.deliveries[0].connection_id, viewer.connection_id)
        self.assertEqual(len(read_enabled.read_snapshot(viewer)["participants"]), 1)

        with self.assertRaises(AwarenessError) as ctx:
            read_enabled.opt_in(viewer, consent_granted=True)
        self.assertEqual(ctx.exception.code, "forbidden_viewer")
        with self.assertRaises(AwarenessError) as ctx:
            read_enabled.publish(viewer, valid_frame())
        self.assertEqual(ctx.exception.code, "forbidden_viewer")

    def test_editor_downgraded_to_viewer_is_purged_immediately(self):
        alice = make_actor(user_id="user-alice", session_id="sess-a", connection_id="conn-a")
        bob = make_actor(user_id="user-bob", session_id="sess-b", connection_id="conn-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")

        self.registry.opt_in(alice, consent_granted=True)
        self.registry.publish(alice, valid_frame())
        self.assertEqual(len(self.registry.read_snapshot(bob)["participants"]), 1)

        # Downgrade Alice to viewer: read_snapshot by Bob immediately purges Alice!
        self.policy.downgrade_to_viewer(TENANT_A, WS_1, NOTE_1, alice.user_id)
        self.assertEqual(self.registry.read_snapshot(bob)["participants"], [])
        self.assertEqual(self.registry.active_count(), 0)

        with self.assertRaises(AwarenessError) as ctx:
            self.registry.publish(alice, valid_frame())
        self.assertEqual(ctx.exception.code, "forbidden_viewer")


class LiveAuthorizationBarrierTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.policy = PolicyFixture()
        self.registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True, max_participants_per_document=1),
            clock=self.clock,
        )

    def test_hidden_note_non_discovery_matches_missing_note_even_at_capacity_and_wrong_epoch(self):
        owner = make_actor(note_id=NOTE_HIDDEN, user_id="user-owner", session_id="sess-o", connection_id="conn-o")
        self.policy.grant(TENANT_A, WS_1, NOTE_HIDDEN, owner.user_id, owner.session_id, role="owner")
        self.registry.opt_in(owner, consent_granted=True)
        self.registry.publish(owner, valid_frame(epoch=EPOCH_1))
        # NOTE_HIDDEN is now at full capacity (1/1) under EPOCH_1.

        outsider_hidden = make_actor(note_id=NOTE_HIDDEN, epoch=EPOCH_2, user_id="user-outsider", session_id="sess-x", connection_id="conn-x1")
        outsider_missing = make_actor(note_id=NOTE_MISSING, epoch=EPOCH_2, user_id="user-outsider", session_id="sess-x", connection_id="conn-x2")
        self.policy.active_sessions.add(("user-outsider", "sess-x"))

        for op_name, fn in (
            ("opt_in", lambda a: self.registry.opt_in(a, consent_granted=True)),
            ("subscribe", lambda a: self.registry.subscribe(a)),
            ("publish", lambda a: self.registry.publish(a, valid_frame(epoch=EPOCH_2))),
            ("read_snapshot", lambda a: self.registry.read_snapshot(a)),
        ):
            with self.subTest(op=op_name):
                with self.assertRaises(AwarenessError) as hidden_err:
                    fn(outsider_hidden)
                with self.assertRaises(AwarenessError) as missing_err:
                    fn(outsider_missing)
                self.assertEqual(hidden_err.exception.code, "unauthorized")
                self.assertEqual(missing_err.exception.code, "unauthorized")
                self.assertEqual(str(hidden_err.exception), str(missing_err.exception))

    def test_callback_exception_is_detached_sanitized_and_preserves_base_exception(self):
        actor = make_actor()

        def failing_policy(_req: AuthorizationRequest) -> AuthorizationDecision:
            raise RuntimeError("psycopg secret_note_title=Payroll user=alice@corp.invalid")

        reg = EphemeralAwarenessRegistry(failing_policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        for op in (
            lambda: reg.opt_in(actor, consent_granted=True),
            lambda: reg.subscribe(actor),
            lambda: reg.publish(actor, valid_frame()),
            lambda: reg.read_snapshot(actor),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "unauthorized")
            self.assertIsNone(ctx.exception.__cause__)
            self.assertTrue(ctx.exception.__suppress_context__)
            self.assertNotIn("Payroll", str(ctx.exception))
            self.assertNotIn("alice@corp.invalid", repr(ctx.exception))

        # BaseException (KeyboardInterrupt) MUST propagate intact!
        def interrupt_policy(_req: AuthorizationRequest) -> AuthorizationDecision:
            raise KeyboardInterrupt("stop-signal")

        reg_int = EphemeralAwarenessRegistry(interrupt_policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        for op in (
            lambda: reg_int.opt_in(actor, consent_granted=True),
            lambda: reg_int.subscribe(actor),
            lambda: reg_int.publish(actor, valid_frame()),
            lambda: reg_int.read_snapshot(actor),
        ):
            with self.assertRaises(KeyboardInterrupt):
                op()

        # Fanout also propagates KeyboardInterrupt without swallowing.
        reg_fanout = EphemeralAwarenessRegistry(self.policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        self.policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="editor")
        reg_fanout.subscribe(actor)
        self.policy.hook = lambda _req: (_ for _ in ()).throw(KeyboardInterrupt("fanout-interrupt"))
        with self.assertRaises(KeyboardInterrupt):
            reg_fanout.fanout_snapshot(actor.document_key)

    def test_malformed_authorization_decision_fails_closed(self):
        actor = make_actor()
        for bad_decision in (
            None,
            {"allowed": True},
            AuthorizationDecision(allowed=1, can_read=True, can_write=True, role="editor", session_active=True),  # type: ignore[arg-type]
            AuthorizationDecision(allowed=True, can_read=True, can_write=True, role="superadmin", session_active=True),
            AuthorizationDecision(allowed=True, can_read=True, can_write=True, role="editor", session_active=True, access_version=-1),
        ):
            reg = EphemeralAwarenessRegistry(lambda _r, d=bad_decision: d, config=AwarenessConfig(enabled=True), clock=self.clock)
            with self.assertRaises(AwarenessError) as ctx:
                reg.read_snapshot(actor)
            self.assertEqual(ctx.exception.code, "unauthorized")

    def test_fanout_barrier_evicts_revoked_and_erroring_subscribers_without_leaking(self):
        reg = EphemeralAwarenessRegistry(self.policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        alice = make_actor(user_id="user-alice", session_id="sess-a", connection_id="conn-a")
        bob = make_actor(user_id="user-bob", session_id="sess-b", connection_id="conn-b")
        carol = make_actor(user_id="user-carol", session_id="sess-c", connection_id="conn-c")
        dave = make_actor(user_id="user-dave", session_id="sess-d", connection_id="conn-d")
        for u in (alice, bob, carol, dave):
            self.policy.grant(TENANT_A, WS_1, NOTE_1, u.user_id, u.session_id, role="editor")
            reg.subscribe(u)

        reg.opt_in(alice, consent_granted=True)

        # Revoke Carol; make Dave's policy callback fail with RuntimeError.
        self.policy.revoke_note(TENANT_A, WS_1, NOTE_1, carol.user_id)

        def hook(req: AuthorizationRequest):
            if req.user_id == dave.user_id:
                raise RuntimeError("transient policy store error")
            return None

        self.policy.hook = hook
        pub = reg.publish(alice, valid_frame())
        delivered_conns = {d.connection_id for d in pub.fanout.deliveries}
        self.assertEqual(delivered_conns, {alice.connection_id, bob.connection_id})
        self.assertEqual(set(pub.fanout.evicted_connections), {carol.connection_id, dave.connection_id})

        snap_fanout = reg.fanout_snapshot(alice.document_key)
        self.assertEqual({d.connection_id for d in snap_fanout.deliveries}, {alice.connection_id, bob.connection_id})

    def test_mid_read_revocation_triggers_final_exposure_barrier(self):
        reg = EphemeralAwarenessRegistry(self.policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        alice = make_actor(user_id="user-alice", session_id="sess-a", connection_id="conn-a")
        bob = make_actor(user_id="user-bob", session_id="sess-b", connection_id="conn-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")

        reg.opt_in(alice, consent_granted=True)
        reg.publish(alice, valid_frame())

        revoked_mid_read = False

        def race_hook(req: AuthorizationRequest):
            nonlocal revoked_mid_read
            # When read_snapshot re-verifies Alice as an active participant, revoke Bob concurrently!
            if not revoked_mid_read and req.user_id == alice.user_id and req.action == "publish":
                revoked_mid_read = True
                self.policy.revoke_session(bob.user_id, bob.session_id)
                reg.on_logout(bob.user_id, bob.session_id)
            return None

        self.policy.hook = race_hook
        with self.assertRaises(AwarenessError) as ctx:
            reg.read_snapshot(bob)
        self.assertEqual(ctx.exception.code, "unauthorized")


class QuotasAndRateLimitsTests(unittest.TestCase):
    def test_active_participant_caps_per_user_doc_and_tenant(self):
        clock = FakeClock()
        policy = PolicyFixture()
        reg = EphemeralAwarenessRegistry(
            policy,
            config=AwarenessConfig(
                enabled=True,
                max_connections_per_user_per_document=2,
                max_participants_per_user=3,
                max_participants_per_document=3,
                max_participants_per_tenant=4,
            ),
            clock=clock,
        )

        # User A opens 2 tabs on NOTE_1 (hits max_connections_per_user_per_document=2).
        a1 = make_actor(note_id=NOTE_1, user_id="u-a", session_id="s-a", connection_id="a-t1")
        a2 = make_actor(note_id=NOTE_1, user_id="u-a", session_id="s-a", connection_id="a-t2")
        a3 = make_actor(note_id=NOTE_1, user_id="u-a", session_id="s-a", connection_id="a-t3")
        policy.grant(TENANT_A, WS_1, NOTE_1, "u-a", "s-a", role="editor")
        reg.opt_in(a1, consent_granted=True)
        reg.publish(a1, valid_frame(clock=1))
        reg.publish(a2, valid_frame(clock=2))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(a3, valid_frame(clock=3))
        self.assertEqual(ctx.exception.code, "capacity")

        # User A opens 1 tab on NOTE_2 (total user A = 3, hits max_participants_per_user=3).
        a_doc2 = make_actor(note_id=NOTE_2, user_id="u-a", session_id="s-a", connection_id="a-d2-t1")
        a_doc2_b = make_actor(note_id=NOTE_2, user_id="u-a", session_id="s-a", connection_id="a-d2-t2")
        policy.grant(TENANT_A, WS_1, NOTE_2, "u-a", "s-a", role="editor")
        reg.opt_in(a_doc2, consent_granted=True)
        reg.publish(a_doc2, valid_frame(clock=1))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(a_doc2_b, valid_frame(clock=2))
        self.assertEqual(ctx.exception.code, "capacity")

        # User B joins NOTE_1 (doc total = 3, hits max_participants_per_document=3 AND tenant total = 4).
        b1 = make_actor(note_id=NOTE_1, user_id="u-b", session_id="s-b", connection_id="b-t1")
        c1 = make_actor(note_id=NOTE_1, user_id="u-c", session_id="s-c", connection_id="c-t1")
        c_doc2 = make_actor(note_id=NOTE_2, user_id="u-c", session_id="s-c", connection_id="c-d2")
        policy.grant(TENANT_A, WS_1, NOTE_1, "u-b", "s-b", role="editor")
        policy.grant(TENANT_A, WS_1, NOTE_1, "u-c", "s-c", role="editor")
        policy.grant(TENANT_A, WS_1, NOTE_2, "u-c", "s-c", role="editor")
        reg.opt_in(b1, consent_granted=True)
        reg.opt_in(c1, consent_granted=True)
        reg.opt_in(c_doc2, consent_granted=True)
        reg.publish(b1, valid_frame(clock=1))

        # Updating an already-active connection at capacity MUST still succeed!
        reg.publish(b1, valid_frame(clock=5))

        # New participant on NOTE_1 blocked by per-document cap (3).
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(c1, valid_frame(clock=1))
        self.assertEqual(ctx.exception.code, "capacity")

        # New participant on NOTE_2 blocked by per-tenant cap (4).
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(c_doc2, valid_frame(clock=1))
        self.assertEqual(ctx.exception.code, "capacity")

        # Tenant B is completely isolated from Tenant A's cap!
        tb = make_actor(tenant_id=TENANT_B, note_id=NOTE_1, user_id="u-tb", session_id="s-tb", connection_id="tb-t1")
        policy.grant(TENANT_B, WS_1, NOTE_1, "u-tb", "s-tb", role="editor")
        reg.opt_in(tb, consent_granted=True)
        reg.publish(tb, valid_frame(clock=1))
        self.assertEqual(reg.active_count(tb.document_key), 1)

    def test_frame_rate_limits_across_connection_user_doc_and_tenant(self):
        clock = FakeClock()
        policy = PolicyFixture()
        reg = EphemeralAwarenessRegistry(
            policy,
            config=AwarenessConfig(
                enabled=True,
                rate_window_seconds=1.0,
                max_frames_per_window_per_connection=2,
                max_frames_per_window_per_user=3,
                max_frames_per_window_per_document=4,
                max_frames_per_window_per_tenant=5,
            ),
            clock=clock,
        )

        a1 = make_actor(user_id="u-a", session_id="s-a", connection_id="a1")
        a2 = make_actor(user_id="u-a", session_id="s-a", connection_id="a2")
        b1 = make_actor(user_id="u-b", session_id="s-b", connection_id="b1")
        c_doc2 = make_actor(note_id=NOTE_2, user_id="u-c", session_id="s-c", connection_id="c1")
        for u in (a1, b1, c_doc2):
            policy.grant(TENANT_A, WS_1, u.note_id, u.user_id, u.session_id, role="editor")
            reg.opt_in(u, consent_granted=True)

        # Connection cap = 2.
        reg.publish(a1, valid_frame(clock=1))
        reg.publish(a1, valid_frame(clock=2))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(a1, valid_frame(clock=3))
        self.assertEqual(ctx.exception.code, "rate_limited")

        # User cap = 3 (a1 used 2, a2 can use 1, second on a2 fails).
        reg.publish(a2, valid_frame(clock=1))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(a2, valid_frame(clock=2))
        self.assertEqual(ctx.exception.code, "rate_limited")

        # Document cap = 4 (NOTE_1 has 3, b1 uses 1, second on b1 fails).
        reg.publish(b1, valid_frame(clock=1))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(b1, valid_frame(clock=2))
        self.assertEqual(ctx.exception.code, "rate_limited")

        # Tenant cap = 5 (TENANT_A has 4, c_doc2 uses 1, second on c_doc2 fails).
        reg.publish(c_doc2, valid_frame(clock=1))
        with self.assertRaises(AwarenessError) as ctx:
            reg.publish(c_doc2, valid_frame(clock=2))
        self.assertEqual(ctx.exception.code, "rate_limited")

        # After sliding window elapses, publishing resumes cleanly.
        clock.advance(1.01)
        reg.publish(a1, valid_frame(clock=10))


class TtlExpiryAndRevocationCleanupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(500.0)
        self.policy = PolicyFixture()
        self.registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True, ttl_seconds=30.0),
            clock=self.clock,
        )

    def test_monotonic_ttl_expiry_boundary_and_heartbeat_refresh(self):
        alice = make_actor(user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")
        self.registry.opt_in(alice, consent_granted=True)

        first = self.registry.publish(alice, valid_frame(clock=1))
        self.clock.advance(29.5)
        snap = self.registry.read_snapshot(bob)
        self.assertEqual(len(snap["participants"]), 1)
        self.assertEqual(snap["participants"][0]["ttl_remaining_ms"], 500)

        # Heartbeat refreshes expiry without changing handle.
        refreshed = self.registry.publish(alice, valid_frame(clock=2))
        self.assertEqual(refreshed.handle, first.handle)
        self.clock.advance(29.9)
        self.assertEqual(len(self.registry.read_snapshot(bob)["participants"]), 1)

        # Exact boundary (now >= expires_at) immediately expires entry.
        self.clock.advance(0.1)
        self.assertEqual(self.registry.read_snapshot(bob)["participants"], [])
        self.assertEqual(self.registry.active_count(), 0)

    def test_disconnect_logout_password_change_and_access_revocation_across_multi_tab(self):
        a_s1_t1 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s1", connection_id="a-s1-t1")
        a_s1_t2 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s1", connection_id="a-s1-t2")
        a_s1_d2 = make_actor(note_id=NOTE_2, user_id="u-alice", session_id="s1", connection_id="a-s1-d2")
        a_s2_d1 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s2", connection_id="a-s2-d1")
        bob = make_actor(note_id=NOTE_1, user_id="u-bob", session_id="sb", connection_id="bob-t1")

        for u in (a_s1_t1, a_s1_d2, a_s2_d1, bob):
            self.policy.grant(TENANT_A, WS_1, u.note_id, u.user_id, u.session_id, role="editor")
            self.registry.opt_in(u, consent_granted=True)

        self.registry.publish(a_s1_t1, valid_frame(clock=1))
        self.registry.publish(a_s1_t2, valid_frame(clock=2))
        self.registry.publish(a_s1_d2, valid_frame(clock=3))
        self.registry.publish(a_s2_d1, valid_frame(clock=4))
        self.registry.publish(bob, valid_frame(clock=5))
        self.assertEqual(self.registry.active_count(), 5)

        # 1. Single tab disconnect removes ONLY that tab.
        disc = self.registry.on_disconnect(a_s1_t1.connection_id)
        self.assertEqual(disc.purged_connections, (a_s1_t1.connection_id,))
        self.assertEqual(self.registry.active_count(), 4)

        # 2. Logout of s1 purges ALL remaining s1 tabs across NOTE_1 and NOTE_2 + consents, leaving s2 and Bob intact.
        logout = self.registry.on_logout("u-alice", "s1")
        self.assertEqual(set(logout.purged_connections), {a_s1_t2.connection_id, a_s1_d2.connection_id})
        self.assertEqual(logout.purged_consents, 2)
        self.assertEqual(self.registry.active_count(), 2)  # a_s2_d1 + bob

        # 3. Password change purges ALL sessions of u-alice across all docs, leaving Bob intact.
        pw = self.registry.on_password_change("u-alice")
        self.assertEqual(pw.purged_connections, (a_s2_d1.connection_id,))
        self.assertEqual(pw.purged_consents, 1)
        self.assertEqual(self.registry.active_count(), 1)
        self.assertEqual(len(self.registry.read_snapshot(bob)["participants"]), 1)

        # 4. Epoch change purges Bob on EPOCH_1.
        ep = self.registry.on_epoch_changed(TENANT_A, WS_1, NOTE_1, old_epoch=EPOCH_1)
        self.assertEqual(ep.purged_connections, (bob.connection_id,))
        self.assertEqual(self.registry.active_count(), 0)

    def test_access_version_bump_fail_closed_and_reauthorize_modes(self):
        alice = make_actor(user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")

        self.registry.opt_in(alice, consent_granted=True)
        self.registry.opt_in(bob, consent_granted=True)
        self.registry.publish(alice, valid_frame(clock=1))
        self.registry.publish(bob, valid_frame(clock=2))
        self.assertEqual(self.registry.active_count(), 2)

        # Revoke Alice in policy (bumps policy.access_version to 2); reauthorize=True keeps Bob & purges Alice.
        self.policy.revoke_note(TENANT_A, WS_1, NOTE_1, alice.user_id)
        purged = self.registry.on_access_version_bump(self.policy.access_version, reauthorize=True)
        self.assertEqual(purged.purged_connections, (alice.connection_id,))
        self.assertEqual(self.registry.active_count(), 1)

        # Fail-closed bump (reauthorize=False) purges Bob when version advances to 3,
        # and rejects stale policy decisions returning access_version < 3.
        purged2 = self.registry.on_access_version_bump(3, reauthorize=False)
        self.assertEqual(purged2.purged_connections, (bob.connection_id,))
        self.assertEqual(self.registry.active_count(), 0)
        with self.assertRaises(AwarenessError) as ctx:
            self.registry.read_snapshot(bob)
        self.assertEqual(ctx.exception.code, "unauthorized")

        # Once policy advances to version 3, Bob can read again.
        self.policy.access_version = 3
        self.assertEqual(self.registry.read_snapshot(bob)["participants"], [])

    def test_clear_state_removes_presence_and_emits_remove_fanout(self):
        alice = make_actor(user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")

        self.registry.opt_in(alice, consent_granted=True)
        self.registry.subscribe(bob)
        pub = self.registry.publish(alice, valid_frame(clock=1))
        self.assertEqual(self.registry.active_count(), 1)

        cleared = self.registry.publish(alice, valid_frame(state="clear"))
        self.assertEqual(cleared.action, "remove")
        self.assertEqual(cleared.handle, pub.handle)
        self.assertEqual(self.registry.active_count(), 0)
        self.assertEqual(len(cleared.fanout.deliveries), 1)
        self.assertEqual(cleared.fanout.deliveries[0].payload["action"], "remove")
        self.assertEqual(cleared.fanout.deliveries[0].payload["handle"], pub.handle)

        # Second clear is an idempotent noop.
        noop = self.registry.publish(alice, valid_frame(state="clear"))
        self.assertEqual(noop.action, "noop")
        self.assertIsNone(noop.handle)

    def test_purge_all_clears_doc_seq_and_all_sibling_maps(self):
        # Reproduce publishing from two tabs in each of two documents, plus
        # subscriptions and scoped access-version floors, then expiring and resetting.
        d1_t1 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s-a", connection_id="d1-t1")
        d1_t2 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s-a", connection_id="d1-t2")
        d2_t1 = make_actor(note_id=NOTE_2, user_id="u-alice", session_id="s-a", connection_id="d2-t1")
        d2_t2 = make_actor(note_id=NOTE_2, user_id="u-alice", session_id="s-a", connection_id="d2-t2")
        bob = make_actor(note_id=NOTE_1, user_id="u-bob", session_id="s-b", connection_id="bob-1")

        self.policy.grant(TENANT_A, WS_1, NOTE_1, "u-alice", "s-a", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, "u-alice", "s-a", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, "u-bob", "s-b", role="editor")

        self.registry.opt_in(d1_t1, consent_granted=True)
        self.registry.opt_in(d2_t1, consent_granted=True)
        self.registry.subscribe(bob)

        self.assertEqual(self.registry.publish(d1_t1, valid_frame(clock=1)).seq, 1)
        self.assertEqual(self.registry.publish(d1_t2, valid_frame(clock=2)).seq, 2)
        self.assertEqual(self.registry.publish(d2_t1, valid_frame(clock=3)).seq, 1)
        self.assertEqual(self.registry.publish(d2_t2, valid_frame(clock=4)).seq, 2)

        self.registry.on_access_version_bump(1, tenant_id=TENANT_A)
        self.registry.on_access_version_bump(1, workspace_id=WS_1)
        self.registry.on_access_version_bump(1, note_id=NOTE_1)
        self.registry.on_access_version_bump(1, user_id="u-alice")
        self.registry.subscribe(bob)

        # Expire entries and perform full reset.
        self.clock.advance(31.0)
        self.registry.purge_expired()
        # Room 1 still has subscriber bob before purge_all, so room 1 stays monotonic
        # while unobserved room 2 was already reclaimed on TTL expiry.
        self.assertIn(d1_t1.document_key, self.registry._doc_seq)
        self.assertNotIn(d2_t1.document_key, self.registry._doc_seq)

        self.registry.purge_all()

        # Every internal state dict in the registry must be completely empty.
        for attr in (
            "_entries",
            "_subscribers",
            "_consents",
            "_doc_seq",
            "_conn_rates",
            "_user_rates",
            "_doc_rates",
            "_tenant_rates",
            "_tenant_min_access_version",
            "_workspace_min_access_version",
            "_note_min_access_version",
            "_user_min_access_version",
        ):
            self.assertEqual(getattr(self.registry, attr), {}, f"Expected empty {attr} after purge_all()")

        snap = self.registry.read_snapshot(bob)
        self.assertEqual(snap["participants"], [])
        self.assertEqual(snap["seq"], 0)

    def test_retired_epoch_keys_pruned_across_rotation_and_expiry_while_preserving_live_rooms(self):
        # Keep NOTE_2 live with a subscriber throughout NOTE_1's multi-epoch rotation.
        live_pub = make_actor(note_id=NOTE_2, epoch=EPOCH_1, user_id="u-live", session_id="s-live", connection_id="live-p")
        live_sub = make_actor(note_id=NOTE_2, epoch=EPOCH_1, user_id="u-sub", session_id="s-sub", connection_id="live-s")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, "u-live", "s-live", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, "u-sub", "s-sub", role="editor")
        self.registry.opt_in(live_pub, consent_granted=True)
        self.registry.subscribe(live_sub)
        self.assertEqual(self.registry.publish(live_pub, valid_frame(epoch=EPOCH_1, clock=1)).seq, 1)
        self.assertEqual(self.registry.publish(live_pub, valid_frame(epoch=EPOCH_1, clock=2)).seq, 2)

        self.policy.grant(TENANT_A, WS_1, NOTE_1, "u-rot", "s-rot", role="editor")
        retired_keys: list[DocumentKey] = []

        for idx in range(8):
            ep = str(uuid.uuid4())
            t1 = make_actor(note_id=NOTE_1, epoch=ep, user_id="u-rot", session_id="s-rot", connection_id=f"rot-{idx}-1")
            t2 = make_actor(note_id=NOTE_1, epoch=ep, user_id="u-rot", session_id="s-rot", connection_id=f"rot-{idx}-2")
            self.registry.opt_in(t1, consent_granted=True)
            self.assertEqual(self.registry.publish(t1, valid_frame(epoch=ep, clock=1)).seq, 1)
            self.assertEqual(self.registry.publish(t2, valid_frame(epoch=ep, clock=2)).seq, 2)
            retired_keys.append(t1.document_key)

            if idx % 2 == 0:
                # Explicit epoch retirement (even with an active subscriber attached).
                self.registry.subscribe(t1)
                self.registry.on_epoch_changed(TENANT_A, WS_1, NOTE_1, old_epoch=ep)
                self.assertNotIn(t1.document_key, self.registry._doc_seq)
                self.assertNotIn(t1.document_key, self.registry._doc_rates)
                self.assertNotIn(t1.document_key, self.registry._entries)
                self.assertNotIn(t1.document_key, self.registry._subscribers)
            else:
                # Natural TTL expiry with no subscribers must also reclaim _doc_seq and rate buckets.
                self.clock.advance(31.0)
                self.registry.purge_expired()
                self.assertNotIn(t1.document_key, self.registry._doc_seq)
                self.assertNotIn(t1.document_key, self.registry._doc_rates)
                self.assertNotIn(t1.document_key, self.registry._entries)

        # None of the retired epochs remain in _doc_seq; only live NOTE_2 remains.
        for rk in retired_keys:
            self.assertNotIn(rk, self.registry._doc_seq)
        self.assertEqual(set(self.registry._doc_seq.keys()), {live_pub.document_key})

        # Even though live_pub expired during the clock advances, live_sub kept the
        # room live so sequence ordering never regressed and continues monotonically.
        self.assertEqual(self.registry.read_snapshot(live_sub)["seq"], 2)
        self.assertEqual(self.registry.publish(live_pub, valid_frame(epoch=EPOCH_1, clock=3)).seq, 3)

        # Once the publisher clears and the last subscriber unsubscribes, _doc_seq is reclaimed.
        self.assertEqual(self.registry.publish(live_pub, valid_frame(epoch=EPOCH_1, state="clear")).seq, 4)
        self.assertEqual(self.registry._doc_seq.get(live_pub.document_key), 4)
        self.registry.unsubscribe(live_sub.connection_id)
        self.assertEqual(self.registry._doc_seq, {})

    def test_revocation_and_access_version_bump_prune_empty_doc_seq_and_subsumed_floors(self):
        alice_d1 = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s-a", connection_id="a-d1")
        alice_d2 = make_actor(note_id=NOTE_2, user_id="u-alice", session_id="s-a", connection_id="a-d2")
        bob_d2 = make_actor(note_id=NOTE_2, user_id="u-bob", session_id="s-b", connection_id="b-d2")

        self.policy.grant(TENANT_A, WS_1, NOTE_1, "u-alice", "s-a", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, "u-alice", "s-a", role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, "u-bob", "s-b", role="editor")

        self.registry.opt_in(alice_d1, consent_granted=True)
        self.registry.opt_in(alice_d2, consent_granted=True)
        self.registry.opt_in(bob_d2, consent_granted=True)

        self.assertEqual(self.registry.publish(alice_d1, valid_frame(clock=1)).seq, 1)
        self.assertEqual(self.registry.publish(alice_d2, valid_frame(clock=1)).seq, 1)
        self.assertEqual(self.registry.publish(bob_d2, valid_frame(clock=2)).seq, 2)

        # Revoke Alice across NOTE_1 and NOTE_2 and reauthorize on bump:
        # NOTE_1 becomes empty and is pruned from _doc_seq; NOTE_2 stays live with Bob.
        self.policy.revoke_note(TENANT_A, WS_1, NOTE_1, "u-alice")
        self.policy.revoke_note(TENANT_A, WS_1, NOTE_2, "u-alice")
        self.registry.on_access_version_bump(self.policy.access_version, reauthorize=True)

        self.assertNotIn(alice_d1.document_key, self.registry._doc_seq)
        self.assertEqual(self.registry._doc_seq.get(bob_d2.document_key), 2)
        self.assertEqual(self.registry.publish(bob_d2, valid_frame(clock=3)).seq, 3)

        # Add a scoped version floor, then a higher global bump: scoped floor is pruned
        # and Bob's room is purged (reauthorize=False), leaving _doc_seq empty.
        self.registry.on_access_version_bump(self.policy.access_version, note_id=NOTE_2)
        self.assertIn((None, None, NOTE_2), self.registry._note_min_access_version)
        self.registry.on_access_version_bump(self.policy.access_version + 1, reauthorize=False)
        self.assertEqual(self.registry._doc_seq, {})
        self.assertEqual(self.registry._note_min_access_version, {})


class ZeroPersistenceAndC1UntouchedTests(unittest.TestCase):
    def test_zero_persistence_imports_and_non_serializable_registry(self):
        self.assertEqual(PERSISTENCE_MODE, "ephemeral_memory_only")
        module_path = pathlib.Path(__file__).resolve().parent.parent / "app" / "collaboration_awareness.py"
        tree = ast.parse(module_path.read_text(encoding="utf-8"))
        forbidden = {
            "os",
            "pathlib",
            "io",
            "sqlite3",
            "psycopg",
            "boto3",
            "neo4j",
            "httpx",
            "fastapi",
            "starlette",
            "store",
            "infra",
            "collaboration_store",
            "collaboration_transport",
            "logging",
            "pickle",
            "shelve",
        }
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""]
            else:
                continue
            for name in names:
                self.assertFalse(set(name.split(".")) & forbidden, f"Forbidden persistence/IO import: {name}")

        reg = EphemeralAwarenessRegistry(PolicyFixture())
        with self.assertRaises(TypeError):
            pickle.dumps(reg)

    def test_c1_transport_still_rejects_awareness_frames_untouched(self):
        from fastapi import FastAPI
        from app import collaboration_transport as transport
        from app.domain.collaboration import PROTOCOL

        app = FastAPI()
        transport.install(app, "https://synthetic.invalid", lambda: None, lambda: None)
        endpoint = next(
            route.endpoint
            for route in app.routes
            if getattr(route, "path", None) == "/api/collaboration/{workspace_id}/{note_id}/ws"
        )

        epoch = str(uuid.uuid4())
        incoming = [
            {"type": "websocket.receive", "text": json.dumps({"type": "hello", "protocol": 1, "epoch": epoch, "csrf": "synthetic-csrf"})},
            {"type": "websocket.receive", "text": json.dumps(valid_frame(epoch=epoch))},
        ]

        class MockSocket:
            headers = {
                "origin": "https://synthetic.invalid",
                "host": "synthetic.invalid",
                "sec-websocket-protocol": PROTOCOL,
            }
            cookies = {"__Host-wiki": "synthetic-cookie"}
            query_params: dict = {}
            scope = {"subprotocols": [PROTOCOL]}

            def __init__(self) -> None:
                self.frames: list[dict] = []
                self.code: int | None = None

            async def accept(self, **_kwargs) -> None:
                pass

            async def receive(self) -> dict:
                return incoming.pop(0) if incoming else {"type": "websocket.disconnect", "code": 1000}

            async def send(self, message: dict) -> None:
                self.frames.append(json.loads(message["text"]))

            async def close(self, code: int) -> None:
                self.code = code

        async def passthrough_gated_send(socket, _scope, _note_id, value):
            await socket.send({"type": "websocket.send", "text": json.dumps(value)})

        socket = MockSocket()
        with (
            patch.object(transport, "enabled", return_value=True),
            patch.object(transport, "session_scope", return_value=object()),
            patch.object(transport.store, "reserve"),
            patch.object(transport.store, "snapshot", return_value=None),
            patch.object(transport.store, "receive"),
            patch.object(transport.store, "release") as release_mock,
            patch.object(transport, "gated_send", side_effect=passthrough_gated_send),
        ):
            asyncio.run(endpoint(socket, WS_1, NOTE_1))

        self.assertEqual(socket.frames, [{"type": "error", "code": "invalid_message"}])
        self.assertEqual(socket.code, 1008)
        release_mock.assert_called_once()


if __name__ == "__main__":
    unittest.main()
