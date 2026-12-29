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
    MAX_DISPLAY_NAME_BYTES,
    MAX_DISPLAY_NAME_CHARS,
    MAX_FRAME_BYTES,
    PERSISTENCE_MODE,
    SAFE_PALETTE,
    AwarenessActor,
    AwarenessConfig,
    AwarenessError,
    AwarenessPreference,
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
    display_name: str | None = None,
) -> AwarenessActor:
    return AwarenessActor(
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        note_id=note_id,
        epoch=epoch,
        user_id=user_id,
        session_id=session_id,
        connection_id=connection_id,
        display_name=display_name,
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
    def test_defaults_are_strictly_disabled_and_preference_defaults_on(self):
        cfg = AwarenessConfig()
        self.assertFalse(cfg.enabled)
        self.assertEqual(AWARENESS_PROTOCOL, "graphstead-awareness-v1")
        self.assertEqual(AWARENESS_SCHEMA_VERSION, 1)
        pref = AwarenessPreference(tenant_id=TENANT_A, user_id="user-alice")
        self.assertTrue(pref.opted_in)
        self.assertFalse(pref.opt_out)
        self.assertIsNone(pref.display_name)

    def test_non_bool_enabled_rejected(self):
        for bad in (1, 0, "true", "1", None):
            with self.assertRaises(ValueError):
                AwarenessConfig(enabled=bad)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                AwarenessConfig(reverify_participants_on_read=bad)  # type: ignore[arg-type]

    def test_disabled_registry_fails_closed_without_invoking_authorizer(self):
        policy = PolicyFixture()
        actor = make_actor()
        policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="owner")
        registry = EphemeralAwarenessRegistry(policy)
        self.assertFalse(registry.enabled)

        for op in (
            lambda: registry.opt_in(actor, consent_granted=True),
            lambda: registry.set_opt_out(actor, False),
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
        self.assertTrue(registry.get_preference(actor).opt_out)
        self.assertEqual(registry.on_disconnect(actor.connection_id).purged_connections, ())
        self.assertEqual(registry.on_logout(actor.user_id, actor.session_id).purged_connections, ())
        self.assertEqual(registry.on_password_change(actor.user_id).purged_connections, ())
        self.assertEqual(registry.on_access_revoked(user_id=actor.user_id).purged_connections, ())
        self.assertEqual(registry.purge_all().purged_connections, ())
        self.assertFalse(registry.get_preference(actor).opt_out)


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
        self.assertIsNone(parsed_clear.display_name)

    def test_validates_bounded_display_name_in_frame(self):
        frame = valid_frame()
        frame["display_name"] = "  Alice  "
        parsed = validate_awareness_frame(frame, expected_epoch=EPOCH_1)
        self.assertEqual(parsed.display_name, "Alice")

        max_ascii = "a" * MAX_DISPLAY_NAME_CHARS
        self.assertEqual(len(max_ascii.encode("utf-8")), MAX_DISPLAY_NAME_BYTES // 2)
        for valid_name in (max_ascii, "é" * 64):
            ok_frame = valid_frame()
            ok_frame["display_name"] = valid_name
            self.assertEqual(
                validate_awareness_frame(ok_frame, expected_epoch=EPOCH_1).display_name,
                valid_name,
            )

        for bad_name in (
            "",
            "   ",
            "\n",
            "Bad\nName",
            "Bad\tName",
            "Bad\rName",
            "alice@example.invalid",
            "a" * (MAX_DISPLAY_NAME_CHARS + 1),
            "é" * 65,
            "😀" * 40,
            "Ali\u200bce",
            "Ali\u200dce",
            "\u202eAlice",
            "Ali\ufeffce",
            "bad\x7fname",
            "bad\ud800name",
            "\tAlice",
            "\nAlice",
            "Alice\r",
            "Alice\n",
            "Alice\t",
            "Alice\u2028",
            "Alice\u2029",
            "\u2028Alice",
            "\u2029Alice",
            "\u00a0",
            "\u3000",
            "  \u2003  ",
            123,
            None,
        ):
            bad_frame = valid_frame()
            bad_frame["display_name"] = bad_name
            with self.assertRaises(AwarenessError) as ctx:
                validate_awareness_frame(bad_frame, expected_epoch=EPOCH_1)
            self.assertEqual(ctx.exception.code, "invalid_message")

        clear_with_name = valid_frame(state="clear")
        clear_with_name["display_name"] = "Alice"
        with self.assertRaises(AwarenessError) as ctx:
            validate_awareness_frame(clear_with_name, expected_epoch=EPOCH_1)
        self.assertEqual(ctx.exception.code, "invalid_message")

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

        self.registry.subscribe(bob_doc1)

        # Default-ON once enabled: no explicit opt-in is required.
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
        self.assertNotIn("display_name", p)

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

    def test_default_on_opt_out_purges_all_tabs_and_documents_until_reenabled(self):
        alice_t1 = make_actor(note_id=NOTE_1, user_id="user-alice", session_id="sess-1", connection_id="a-d1-t1")
        alice_t2 = make_actor(note_id=NOTE_1, user_id="user-alice", session_id="sess-1", connection_id="a-d1-t2")
        alice_d2 = make_actor(note_id=NOTE_2, user_id="user-alice", session_id="sess-1", connection_id="a-d2-t1")
        bob = make_actor(note_id=NOTE_1, user_id="user-bob", session_id="sess-b", connection_id="b-d1-t1")
        for actor in (alice_t1, alice_d2, bob):
            self.policy.grant(TENANT_A, WS_1, actor.note_id, actor.user_id, actor.session_id, role="editor")

        # Default-ON when deployment gate is enabled: no explicit opt-in required.
        pref = self.registry.get_preference(alice_t1)
        self.assertTrue(pref.opted_in)
        self.assertFalse(pref.opt_out)
        self.assertIsNone(pref.display_name)

        self.registry.opt_in(alice_t1, display_name="  Alice  ")
        pref = self.registry.get_preference(alice_t1)
        self.assertEqual(pref.display_name, "Alice")
        pub_a1 = self.registry.publish(alice_t1, valid_frame(clock=1))
        pub_a2 = self.registry.publish(alice_t2, valid_frame(clock=2))
        pub_ad2 = self.registry.publish(alice_d2, valid_frame(clock=3))
        pub_b = self.registry.publish(bob, valid_frame(clock=4))
        self.assertEqual(self.registry.active_count(), 4)
        assert pub_a1.participant is not None and pub_b.participant is not None
        self.assertEqual(pub_a1.participant.display_name, "Alice")
        self.assertIsNone(pub_b.participant.display_name)

        # Turning the user setting OFF immediately purges every tab and document.
        purged = self.registry.set_opt_out(alice_t1, True)
        self.assertEqual(purged.purged_consents, 0)
        self.assertEqual(
            set(purged.purged_connections),
            {alice_t1.connection_id, alice_t2.connection_id, alice_d2.connection_id},
        )
        self.assertEqual(
            len(purged.purged_handles.get(alice_t1.document_key, ())), 2
        )
        self.assertEqual(self.registry.active_count(), 1)
        pref = self.registry.get_preference(alice_t1)
        self.assertFalse(pref.opted_in)
        self.assertTrue(pref.opt_out)
        self.assertEqual(pref.display_name, "Alice")

        bob_snap = self.registry.read_snapshot(bob)
        self.assertEqual([p["handle"] for p in bob_snap["participants"]], [pub_b.handle])
        self.assertNotIn("Alice", json.dumps(bob_snap))
        self.assertNotIn(pub_a1.handle, json.dumps(bob_snap))

        # Subsequent publishes are rejected across tabs and documents until re-enabled.
        for actor in (alice_t1, alice_t2, alice_d2):
            with self.assertRaises(AwarenessError) as ctx:
                self.registry.publish(actor, valid_frame())
            self.assertEqual(ctx.exception.code, "consent_required")
        self.assertEqual(self.registry.active_count(), 1)

        # Re-enabling restores default-ON publishing with a fresh opaque handle.
        self.registry.set_opt_out(alice_t1, False)
        pref = self.registry.get_preference(alice_t1)
        self.assertTrue(pref.opted_in)
        self.assertFalse(pref.opt_out)
        self.assertEqual(pref.display_name, "Alice")
        resumed = self.registry.publish(alice_t1, valid_frame(clock=5))
        self.assertNotEqual(resumed.handle, pub_a1.handle)
        assert resumed.participant is not None
        self.assertEqual(resumed.participant.display_name, "Alice")

        # The direct opt_out() entry point applies the same global purge semantics.
        purged2 = self.registry.opt_out(alice_t1)
        self.assertEqual(purged2.purged_connections, (alice_t1.connection_id,))
        self.assertTrue(self.registry.get_preference(alice_t1).opt_out)
        self.assertEqual(self.registry.active_count(), 1)

    def test_editor_only_visibility_denies_viewers_with_zero_presence_discovery(self):
        viewer = make_actor(
            user_id="user-viewer", session_id="sess-v", connection_id="conn-v", display_name="Viewer"
        )
        editor = make_actor(
            user_id="user-editor", session_id="sess-e", connection_id="conn-e", display_name="Editor"
        )
        # Even if a buggy authorizer erroneously sets can_write=True on a viewer, fail closed.
        self.policy.grant(
            TENANT_A, WS_1, NOTE_1, viewer.user_id, viewer.session_id, role="viewer", can_write=True
        )
        self.policy.grant(TENANT_A, WS_1, NOTE_1, editor.user_id, editor.session_id, role="editor")

        pub = self.registry.publish(editor, valid_frame())
        assert pub.participant is not None
        self.assertEqual(pub.participant.display_name, "Editor")
        self.assertEqual(len(self.registry.read_snapshot(editor)["participants"]), 1)

        for op in (
            lambda: self.registry.opt_in(viewer),
            lambda: self.registry.publish(viewer, valid_frame()),
            lambda: self.registry.subscribe(viewer),
            lambda: self.registry.read_snapshot(viewer),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "forbidden_viewer")
            self.assertNotIn("Editor", repr(ctx.exception))
            self.assertNotIn(pub.handle or "", str(ctx.exception))

        # Viewer cannot receive publish fanout or snapshot fanout.
        fanout = self.registry.fanout_snapshot(
            editor.document_key, recipients=(editor, viewer)
        )
        self.assertEqual(
            [d.connection_id for d in fanout.deliveries], [editor.connection_id]
        )
        self.assertIn(viewer.connection_id, fanout.evicted_connections)

        # Viewer never holds presence, and editor snapshot contains only editor.
        snap = self.registry.read_snapshot(editor)
        self.assertEqual(len(snap["participants"]), 1)
        serialized = json.dumps(snap)
        self.assertNotIn("Viewer", serialized)
        self.assertNotIn("Viewer", json.dumps([d.payload for d in pub.fanout.deliveries]))

    def test_display_name_validation_rejects_unsafe_and_bounds_cleanly(self):
        editor = make_actor(user_id="user-editor", session_id="sess-e", connection_id="conn-e")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, editor.user_id, editor.session_id, role="editor")

        line_break_bad_names = (
            "\tAlice",
            "\nAlice",
            "Alice\r",
            "Alice\n",
            "Alice\u2028",
            "Alice\u2029",
            "\u2028Alice",
            "\u2029Alice",
        )
        for bad_name in (
            "alice@example.invalid",
            "bad\nlabel",
            "bad\tlabel",
            "",
            "   ",
            "\u00a0",
            "\u3000",
            "  \u2003  ",
            "Ali\u200bce",
            "\u202eAlice",
            "x" * (MAX_DISPLAY_NAME_CHARS + 1),
            "é" * 65,
            "😀" * 40,
            *line_break_bad_names,
        ):
            with self.subTest(bad_name=repr(bad_name)):
                with self.assertRaises(AwarenessError) as ctx:
                    self.registry.opt_in(editor, display_name=bad_name)
                self.assertEqual(ctx.exception.code, "invalid_message")
                with self.assertRaises(AwarenessError) as ctx:
                    self.registry.publish(editor, valid_frame(), display_name=bad_name)
                self.assertEqual(ctx.exception.code, "invalid_message")
                with self.assertRaises(AwarenessError):
                    make_actor(display_name=bad_name)
                with self.assertRaises(AwarenessError):
                    AwarenessPreference(
                        tenant_id=TENANT_A,
                        user_id="user-pref",
                        display_name=bad_name,
                    )

        # Explicitly verify profile and frame validators reject Unicode line breaks,
        # leading tabs, and trailing CR/LF before ASCII-space trimming.
        for unsafe in ("\tAlice", "Alice\r", "Alice\n", "Alice\u2028", "Alice\u2029"):
            profile_frame = valid_frame()
            profile_frame["display_name"] = unsafe
            with self.assertRaises(AwarenessError):
                validate_awareness_frame(profile_frame, expected_epoch=EPOCH_1)
            with self.assertRaises(AwarenessError):
                make_actor(display_name=unsafe)
            with self.assertRaises(AwarenessError):
                self.registry.opt_in(editor, display_name=unsafe)

        with self.assertRaises(AwarenessError):
            make_actor(display_name="alice@example.invalid")
        with self.assertRaises(AwarenessError):
            make_actor(display_name="\u202eAlice")

        # Trimmed bounded names work through preference, actor profile, frame, and explicit arg.
        self.registry.opt_in(editor, display_name="  " + ("a" * MAX_DISPLAY_NAME_CHARS) + "  ")
        pub = self.registry.publish(editor, valid_frame())
        assert pub.participant is not None
        self.assertEqual(pub.participant.display_name, "a" * MAX_DISPLAY_NAME_CHARS)

        frame = valid_frame()
        frame["display_name"] = "Frame Name"
        pub2 = self.registry.publish(editor, frame)
        assert pub2.participant is not None
        self.assertEqual(pub2.participant.display_name, "Frame Name")

        # Never auto-populate from account identifiers; only explicit clean names appear.
        actor_profile = make_actor(
            user_id="user-secret-id",
            session_id="sess-secret",
            connection_id="conn-secret",
        )
        self.policy.grant(
            TENANT_A, WS_1, NOTE_1, actor_profile.user_id, actor_profile.session_id, role="editor"
        )
        pub3 = self.registry.publish(actor_profile, valid_frame())
        assert pub3.participant is not None
        self.assertIsNone(pub3.participant.display_name)
        wire = json.dumps(pub3.participant.to_wire())
        for private in (actor_profile.user_id, actor_profile.session_id, actor_profile.connection_id):
            self.assertNotIn(private, wire)

    def test_editor_downgraded_to_viewer_loses_read_publish_and_purges_across_tabs(self):
        alice_t1 = make_actor(note_id=NOTE_1, user_id="user-alice", session_id="sess-a1", connection_id="conn-a1", display_name="Alice")
        alice_t2 = make_actor(note_id=NOTE_1, user_id="user-alice", session_id="sess-a2", connection_id="conn-a2")
        bob = make_actor(note_id=NOTE_1, user_id="user-bob", session_id="sess-b", connection_id="conn-b")
        for actor in (alice_t1, alice_t2, bob):
            self.policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="editor")

        pub1 = self.registry.publish(alice_t1, valid_frame(clock=1))
        pub2 = self.registry.publish(alice_t2, valid_frame(clock=2))
        self.assertEqual(self.registry.active_count(), 2)
        snap = self.registry.read_snapshot(bob)
        self.assertEqual(len(snap["participants"]), 2)
        self.assertIn("Alice", json.dumps(snap))

        # Downgrade Alice to viewer: reading editor immediately purges all her tabs.
        self.policy.downgrade_to_viewer(TENANT_A, WS_1, NOTE_1, alice_t1.user_id)
        self.assertEqual(self.registry.read_snapshot(bob)["participants"], [])
        self.assertEqual(self.registry.active_count(), 0)

        for op in (
            lambda: self.registry.publish(alice_t1, valid_frame()),
            lambda: self.registry.publish(alice_t2, valid_frame()),
            lambda: self.registry.read_snapshot(alice_t1),
            lambda: self.registry.subscribe(alice_t2),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "forbidden_viewer")
        self.assertEqual(self.registry.active_count(), 0)

        # Direct publish/read by the downgraded viewer also cannot reveal stale names/cursors.
        hidden_after_downgrade = json.dumps(self.registry.read_snapshot(bob))
        for leaked in (pub1.handle, pub2.handle, "Alice"):
            self.assertNotIn(leaked or "", hidden_after_downgrade)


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
        secret_uuid = "00000000-0000-4000-8000-000000000101"

        def failing_policy(_req: AuthorizationRequest) -> AuthorizationDecision:
            raise RuntimeError(
                f"psycopg secret_note_title=Payroll note={secret_uuid} user=alice@corp.invalid"
            )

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
            self.assertIsNone(ctx.exception.__context__)
            self.assertTrue(ctx.exception.__suppress_context__)
            self.assertEqual(ctx.exception.args, ("unauthorized",))
            rendered = f"{str(ctx.exception)} {repr(ctx.exception)} {ctx.exception.args!r}"
            self.assertNotIn("Payroll", rendered)
            self.assertNotIn("alice@corp.invalid", rendered)
            self.assertNotIn(secret_uuid, rendered)

        # BaseException (KeyboardInterrupt and SystemExit) MUST propagate intact!
        for base_exc, message in (
            (KeyboardInterrupt, "stop-signal"),
            (SystemExit, "exit-signal"),
        ):
            def interrupt_policy(_req: AuthorizationRequest, exc=base_exc, msg=message) -> AuthorizationDecision:
                raise exc(msg)

            reg_int = EphemeralAwarenessRegistry(interrupt_policy, config=AwarenessConfig(enabled=True), clock=self.clock)
            for op in (
                lambda: reg_int.opt_in(actor, consent_granted=True),
                lambda: reg_int.subscribe(actor),
                lambda: reg_int.publish(actor, valid_frame()),
                lambda: reg_int.read_snapshot(actor),
            ):
                with self.assertRaises(base_exc):
                    op()

        # Fanout also propagates KeyboardInterrupt without swallowing.
        reg_fanout = EphemeralAwarenessRegistry(self.policy, config=AwarenessConfig(enabled=True), clock=self.clock)
        self.policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="editor")
        reg_fanout.subscribe(actor)
        self.policy.hook = lambda _req: (_ for _ in ()).throw(KeyboardInterrupt("fanout-interrupt"))
        with self.assertRaises(KeyboardInterrupt):
            reg_fanout.fanout_snapshot(actor.document_key)

    def test_participant_reverification_policy_errors_are_fully_detached(self):
        secret_uuid = "00000000-0000-4000-8000-000000000202"
        registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True),
            clock=self.clock,
        )
        alice = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(note_id=NOTE_1, user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")
        registry.publish(alice, valid_frame(clock=1))
        registry.subscribe(bob)

        secret = (
            f"psycopg secret_note_title=Payroll note={secret_uuid} "
            "user=alice@corp.invalid"
        )

        def failing_participant_policy(req: AuthorizationRequest):
            if req.user_id == alice.user_id and req.action == "publish":
                raise RuntimeError(secret)
            return None

        self.policy.hook = failing_participant_policy
        for op in (
            lambda: registry.read_snapshot(bob),
            lambda: registry.fanout_snapshot(alice.document_key),
            lambda: registry.publish(bob, valid_frame(clock=2)),
            lambda: registry.subscribe(bob),
        ):
            with self.assertRaises(AwarenessError) as ctx:
                op()
            self.assertEqual(ctx.exception.code, "unauthorized")
            self.assertIsNone(ctx.exception.__cause__)
            self.assertIsNone(ctx.exception.__context__)
            self.assertTrue(ctx.exception.__suppress_context__)
            self.assertEqual(ctx.exception.args, ("unauthorized",))
            rendered = f"{str(ctx.exception)} {repr(ctx.exception)} {ctx.exception.args!r}"
            self.assertNotIn("Payroll", rendered)
            self.assertNotIn("alice@corp.invalid", rendered)
            self.assertNotIn(secret_uuid, rendered)

        for base_exc, message in (
            (KeyboardInterrupt, "participant-stop"),
            (SystemExit, "participant-exit"),
        ):
            def interrupt_participant_policy(req: AuthorizationRequest, exc=base_exc, msg=message):
                if req.user_id == alice.user_id and req.action == "publish":
                    raise exc(msg)
                return None

            self.policy.hook = interrupt_participant_policy
            for op in (
                lambda: registry.read_snapshot(bob),
                lambda: registry.fanout_snapshot(alice.document_key),
            ):
                with self.assertRaises(base_exc):
                    op()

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


class SessionScopedRevocationTests(unittest.TestCase):
    def test_revoking_one_session_preserves_sibling_session_presence_and_fanout(self):
        clock = FakeClock()
        policy = PolicyFixture()
        registry = EphemeralAwarenessRegistry(
            policy,
            config=AwarenessConfig(enabled=True),
            clock=clock,
        )
        a_s1 = make_actor(
            note_id=NOTE_1,
            user_id="u-alice",
            session_id="sess-alice-1",
            connection_id="alice-s1",
            display_name="Alice",
        )
        a_s2 = make_actor(
            note_id=NOTE_1,
            user_id="u-alice",
            session_id="sess-alice-2",
            connection_id="alice-s2",
            display_name="Alice",
        )
        editor_c = make_actor(
            note_id=NOTE_1,
            user_id="u-carol",
            session_id="sess-carol",
            connection_id="carol-s1",
            display_name="Carol",
        )
        for actor in (a_s1, a_s2, editor_c):
            policy.grant(TENANT_A, WS_1, NOTE_1, actor.user_id, actor.session_id, role="editor")

        pub_s1 = registry.publish(a_s1, valid_frame(clock=1))
        pub_s2 = registry.publish(a_s2, valid_frame(clock=2))
        registry.subscribe(a_s1)
        registry.subscribe(a_s2)
        self.assertEqual(registry.active_count(), 2)

        # Revoke only session 1; session 2 remains a valid editor session.
        policy.revoke_session(a_s1.user_id, a_s1.session_id)
        revoked_fanout = registry.fanout_snapshot(
            a_s1.document_key, recipients=(a_s1, a_s2)
        )
        self.assertEqual(
            [d.connection_id for d in revoked_fanout.deliveries],
            [a_s2.connection_id],
        )
        self.assertIn(a_s1.connection_id, revoked_fanout.evicted_connections)
        self.assertNotIn(a_s2.connection_id, revoked_fanout.evicted_connections)
        self.assertEqual(
            [p["handle"] for p in revoked_fanout.deliveries[0].payload["participants"]],
            [pub_s2.handle],
        )

        snap = registry.read_snapshot(editor_c)
        self.assertEqual(
            [p["handle"] for p in snap["participants"]], [pub_s2.handle]
        )
        self.assertEqual(registry.active_count(), 1)
        self.assertNotIn(pub_s1.handle, json.dumps(snap))

        # Session 2 keeps receiving updates; revoked session 1 receives nothing.
        pub_c = registry.publish(editor_c, valid_frame(clock=3))
        delivered = [d.connection_id for d in pub_c.fanout.deliveries]
        self.assertEqual(delivered, [a_s2.connection_id])
        self.assertNotIn(a_s1.connection_id, pub_c.fanout.evicted_connections)

        # Session 1 can no longer publish/read; session 2 still can.
        with self.assertRaises(AwarenessError) as ctx:
            registry.publish(a_s1, valid_frame(clock=4))
        self.assertEqual(ctx.exception.code, "unauthorized")
        resumed = registry.publish(a_s2, valid_frame(clock=5))
        self.assertEqual(resumed.handle, pub_s2.handle)
        self.assertEqual(len(registry.read_snapshot(editor_c)["participants"]), 2)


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
        self.assertEqual(logout.purged_consents, 0)
        self.assertEqual(self.registry.active_count(), 2)  # a_s2_d1 + bob

        # 3. Password change purges ALL sessions of u-alice across all docs, leaving Bob intact.
        pw = self.registry.on_password_change("u-alice")
        self.assertEqual(pw.purged_connections, (a_s2_d1.connection_id,))
        self.assertEqual(pw.purged_consents, 0)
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


class EditorVisibilityAndReclamationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(500.0)
        self.policy = PolicyFixture()

    def test_editor_sees_editor_display_name_and_cursor_on_same_document(self):
        registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True),
            clock=self.clock,
        )
        alice = make_actor(user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")
        registry.opt_in(alice, display_name="  Alice  ")
        registry.opt_in(bob, display_name="Bob")
        registry.subscribe(bob)

        pub = registry.publish(alice, valid_frame(clock=42))
        self.assertEqual(len(pub.fanout.deliveries), 1)
        delivery = pub.fanout.deliveries[0]
        self.assertEqual(delivery.connection_id, bob.connection_id)
        sent = delivery.payload["participant"]
        self.assertEqual(sent["display_name"], "Alice")
        self.assertEqual(sent["selection"]["root"], "body")
        self.assertEqual(sent["selection"]["anchor"], {
            "kind": "item",
            "client": 101,
            "clock": 42,
            "assoc": -1,
        })
        self.assertEqual(sent["selection"]["head"], {
            "kind": "item",
            "client": 101,
            "clock": 44,
            "assoc": 0,
        })
        self.assertTrue(sent["handle"].startswith(HANDLE_PREFIX))

        snap_for_bob = registry.read_snapshot(bob)
        self.assertEqual(len(snap_for_bob["participants"]), 1)
        self.assertEqual(snap_for_bob["participants"][0]["display_name"], "Alice")

        registry.publish(bob, valid_frame(clock=7))
        snap_for_alice = registry.read_snapshot(alice)
        bob_view = next(
            p for p in snap_for_alice["participants"] if p["display_name"] == "Bob"
        )
        self.assertEqual(bob_view["selection"]["anchor"]["clock"], 7)
        self.assertNotEqual(bob_view["handle"], pub.handle)

    def test_editor_on_document_x_cannot_see_document_y(self):
        registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True),
            clock=self.clock,
        )
        alice = make_actor(note_id=NOTE_1, user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(note_id=NOTE_2, user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_2, bob.user_id, bob.session_id, role="editor")
        alice_pub = registry.publish(alice, valid_frame(clock=1), display_name="Alice")
        bob_pub = registry.publish(bob, valid_frame(clock=2), display_name="Bob")

        alice_snap = registry.read_snapshot(alice)
        bob_snap = registry.read_snapshot(bob)
        self.assertEqual(
            [p["handle"] for p in alice_snap["participants"]], [alice_pub.handle]
        )
        self.assertEqual(
            [p["handle"] for p in bob_snap["participants"]], [bob_pub.handle]
        )
        self.assertNotIn("Bob", json.dumps(alice_snap))
        self.assertNotIn("Alice", json.dumps(bob_snap))

        # Cross-document recipient is evicted without receiving document Y snapshot.
        cross = registry.fanout_snapshot(
            bob.document_key, recipients=(alice, bob)
        )
        self.assertEqual([d.connection_id for d in cross.deliveries], [bob.connection_id])
        self.assertEqual(cross.evicted_connections, (alice.connection_id,))
        self.assertEqual(len(cross.deliveries[0].payload["participants"]), 1)
        self.assertEqual(
            cross.deliveries[0].payload["participants"][0]["display_name"], "Bob"
        )

    def test_all_twelve_state_maps_reclaimed_on_expiry_revoke_and_purge_all(self):
        state_maps = (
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
        )
        rate_maps = ("_conn_rates", "_user_rates", "_doc_rates", "_tenant_rates")
        registry = EphemeralAwarenessRegistry(
            self.policy,
            config=AwarenessConfig(enabled=True, ttl_seconds=30.0),
            clock=self.clock,
        )
        alice = make_actor(user_id="u-alice", session_id="s-a", connection_id="c-a")
        bob = make_actor(user_id="u-bob", session_id="s-b", connection_id="c-b")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, alice.user_id, alice.session_id, role="editor")
        self.policy.grant(TENANT_A, WS_1, NOTE_1, bob.user_id, bob.session_id, role="editor")

        pref_key = (TENANT_A, alice.user_id)
        floor_key = (None, WS_1)

        # Preconditions before expiry: preferences, a live subscription, rates,
        # entries, sequence, and a scoped version floor are all populated.
        registry.opt_in(alice, display_name="Alice")
        registry.on_access_version_bump(1, workspace_id=WS_1)
        registry.subscribe(bob)
        pub_exp = registry.publish(alice, valid_frame(clock=1))
        self.assertEqual(registry._consents[pref_key].display_name, "Alice")
        self.assertEqual(registry._workspace_min_access_version, {floor_key: 1})
        self.assertIn(alice.document_key, registry._entries)
        self.assertIn(bob.connection_id, registry._subscribers[alice.document_key])
        self.assertIn(alice.document_key, registry._doc_seq)
        self.assertEqual(
            registry._entries[alice.document_key][alice.connection_id].handle,
            pub_exp.handle,
        )
        for attr in rate_maps:
            self.assertTrue(getattr(registry, attr), f"Expected populated {attr} before expiry")

        # TTL expiry clears entries and stale rate buckets, but preferences, live
        # subscriptions, and version floors must remain.
        self.clock.advance(31.0)
        registry.purge_expired()
        self.assertEqual(registry._entries, {})
        for attr in rate_maps:
            self.assertEqual(getattr(registry, attr), {}, f"Expected empty {attr} after expiry")
        self.assertEqual(registry._consents[pref_key].display_name, "Alice")
        self.assertIn(bob.connection_id, registry._subscribers[alice.document_key])
        self.assertIn(alice.document_key, registry._doc_seq)
        self.assertEqual(registry._workspace_min_access_version, {floor_key: 1})

        # Removing the last live subscriber then reclaims _subscribers and _doc_seq;
        # preferences and version floors still remain.
        registry.unsubscribe(bob.connection_id)
        self.assertEqual(registry._subscribers, {})
        self.assertEqual(registry._doc_seq, {})
        self.assertEqual(registry._consents[pref_key].display_name, "Alice")
        self.assertEqual(registry._workspace_min_access_version, {floor_key: 1})

        # Preconditions before revoke: entries, live subscription, sequence, and
        # rate buckets are populated again.
        pub_revoked = registry.publish(alice, valid_frame(clock=2))
        registry.subscribe(bob)
        self.assertIn(alice.document_key, registry._entries)
        self.assertIn(bob.connection_id, registry._subscribers[alice.document_key])
        self.assertIn(alice.document_key, registry._doc_seq)
        for attr in rate_maps:
            self.assertTrue(getattr(registry, attr), f"Expected populated {attr} before revoke")

        revoked = registry.on_access_revoked(note_id=NOTE_1)
        self.assertEqual(
            revoked.purged_connections, (alice.connection_id, bob.connection_id)
        )
        self.assertEqual(
            revoked.purged_handles[alice.document_key], (pub_revoked.handle,)
        )
        self.assertEqual(registry._entries, {})
        self.assertEqual(registry._subscribers, {})
        self.assertEqual(registry._doc_seq, {})
        for attr in rate_maps:
            self.assertEqual(getattr(registry, attr), {}, f"Expected empty {attr} after revoke")
        self.assertEqual(registry._consents[pref_key].display_name, "Alice")
        self.assertEqual(registry._workspace_min_access_version, {floor_key: 1})

        # Purge all repopulates then clears every one of the twelve state maps,
        # including preferences and version floors.
        registry.publish(alice, valid_frame(clock=3))
        registry.subscribe(bob)
        self.assertIn(alice.document_key, registry._entries)
        self.assertIn(bob.connection_id, registry._subscribers[alice.document_key])
        self.assertEqual(registry._consents[pref_key].display_name, "Alice")
        self.assertEqual(registry._workspace_min_access_version, {floor_key: 1})
        registry.purge_all()
        for attr in state_maps:
            self.assertEqual(getattr(registry, attr), {}, f"Expected empty {attr} after purge_all")
        self.assertEqual(registry.read_snapshot(bob)["participants"], [])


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
