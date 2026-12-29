"""Tests for per-user awareness opt-out settings and migration 35.

Tracking: Graphstead issue #46 (parent C2 #25). Runs with GRAPHSTEAD_TEST_POSTGRES=1
against an isolated private Unix-socket cluster: zero Docker, zero live WSS,
zero deployment enablement, and zero external network.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import secrets
import threading
import time
import unittest
import uuid
from unittest.mock import MagicMock, patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import access, awareness_api, collaboration_awareness_ws, workspace_api
from app.access import AccessScope
from app.collaboration_awareness import (
    AwarenessActor,
    AwarenessConfig,
    AwarenessError,
    AuthorizationDecision,
    AuthorizationRequest,
    EphemeralAwarenessRegistry,
)
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, POLICY_LOCK

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


@contextlib.contextmanager
def awareness_enabled_env(value):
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


def restore_awareness_env(previous):
    if previous is None:
        os.environ.pop("AWARENESS_ENABLED", None)
    else:
        os.environ["AWARENESS_ENABLED"] = previous


class AwarenessSettingsValidationUnit(unittest.TestCase):
    def test_deployment_gate_requires_literal_one(self):
        cases = (
            (None, False),
            ("", False),
            ("0", False),
            ("true", False),
            ("True", False),
            ("yes", False),
            ("2", False),
            (" 1", False),
            ("1 ", False),
            ("01", False),
            ("1", True),
        )
        for value, expected in cases:
            with self.subTest(value=value), awareness_enabled_env(value):
                self.assertIs(awareness_api.deployment_enabled(), expected)

    def setUp(self):
        app = FastAPI()
        self.scope = MagicMock()
        awareness_api.register_awareness_api(
            app,
            lambda: {"scope": self.scope},
            lambda: {"scope": self.scope},
        )
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_put_rejects_invalid_payloads_before_any_mutation(self):
        invalid_bodies = (
            b"",
            b"{",
            b'{"opt_out":',
            b'\xff{"opt_out":true}',
            b"1",
            b'"yes"',
            b"[]",
            b"null",
            b"true",
            b"{}",
            b'{"opt_out": 0}',
            b'{"opt_out": 1}',
            b'{"opt_out": "true"}',
            b'{"opt_out": "false"}',
            b'{"opt_out": null}',
            b'{"opt_out": 1.0}',
            b'{"opt_out": true, "extra": false}',
            b'{"opt_out": false, "user_id": "00000000-0000-0000-0000-000000000099"}',
        )
        with patch.object(
            awareness_api,
            "mutation",
            side_effect=AssertionError("mutation must not run for invalid payload"),
        ):
            for raw in invalid_bodies:
                with self.subTest(raw=raw):
                    response = self.client.put(
                        "/api/settings/awareness",
                        content=raw,
                        headers={"content-type": "application/json"},
                    )
                    self.assertEqual(response.status_code, 400)
                    self.assertEqual(
                        response.json(),
                        {"detail": "Invalid awareness settings request"},
                    )
        self.scope.authenticate.assert_not_called()


class AwarenessSettingsSQL(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        previous_env = os.environ.pop("AWARENESS_ENABLED", None)
        self.addCleanup(restore_awareness_env, previous_env)
        with patch.dict(os.environ, ORIGIN="https://example.invalid"):
            from app import main as main_mod

        self.main = main_mod
        for module in (
            main_mod,
            awareness_api,
            access,
            workspace_api,
            collaboration_awareness_ws,
        ):
            self.patches.enter_context(patch.object(module, "db", self.db))
        self.alice_id = str(uuid.uuid4())
        self.bob_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO app_users(id,username,display_name) VALUES(%s,%s,%s),(%s,%s,%s)",
                (self.alice_id, "alice", "Alice Secret", self.bob_id, "bob", "Bob Secret"),
            )
            c.execute(
                "INSERT INTO workspace_members VALUES(%s,%s,'editor'),(%s,%s,'viewer')",
                (DEFAULT, self.alice_id, DEFAULT, self.bob_id),
            )
        self.alice = AccessScope(Principal(self.alice_id, DEFAULT))
        self.bob = AccessScope(Principal(self.bob_id, DEFAULT))

    def client_for(self, user_id, csrf):
        token = secrets.token_hex(16)
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (self.main.digest(token), csrf, user_id),
            )
        client = TestClient(self.main.app, base_url=self.main.ORIGIN)
        self.addCleanup(client.close)
        client.cookies.set("__Host-wiki", token)
        return client, {"Origin": self.main.ORIGIN, "X-CSRF": csrf}

    def test_migration_35_fresh_upgrade_cascade_and_idempotent_rerun(self):
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM schema_migrations WHERE version=35"
                ).fetchone()["n"],
                1,
            )
            self.assertEqual(
                c.execute("SELECT to_regclass('user_awareness_preferences') AS t").fetchone()["t"],
                "user_awareness_preferences",
            )
            columns = {
                row["column_name"]: row
                for row in c.execute(
                    "SELECT column_name,data_type,is_nullable,column_default "
                    "FROM information_schema.columns WHERE table_schema=%s "
                    "AND table_name='user_awareness_preferences'",
                    (self.schema,),
                ).fetchall()
            }
            self.assertEqual(set(columns), {"user_id", "opt_out", "updated_at"})
            self.assertEqual(columns["user_id"]["data_type"], "uuid")
            self.assertEqual(columns["user_id"]["is_nullable"], "NO")
            self.assertEqual(columns["opt_out"]["data_type"], "boolean")
            self.assertEqual(columns["opt_out"]["is_nullable"], "NO")
            self.assertEqual(columns["opt_out"]["column_default"], "false")
            self.assertEqual(columns["updated_at"]["data_type"], "timestamp with time zone")
            self.assertEqual(columns["updated_at"]["is_nullable"], "NO")
            self.assertIn("now()", columns["updated_at"]["column_default"])
            primary_keys = [
                row["def"]
                for row in c.execute(
                    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint "
                    "WHERE conrelid='user_awareness_preferences'::regclass AND contype='p'"
                ).fetchall()
            ]
            self.assertEqual(primary_keys, ["PRIMARY KEY (user_id)"])
            foreign_keys = [
                row["def"]
                for row in c.execute(
                    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint "
                    "WHERE conrelid='user_awareness_preferences'::regclass AND contype='f'"
                ).fetchall()
            ]
            self.assertEqual(len(foreign_keys), 1)
            self.assertIn(
                "FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE",
                foreign_keys[0],
            )
            notes_before = c.execute("SELECT count(*) AS n FROM notes").fetchone()["n"]
            # Simulate an existing migration-34 database awaiting migration 35.
            c.execute("DROP TABLE user_awareness_preferences")
            c.execute("DELETE FROM schema_migrations WHERE version=35")

        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM schema_migrations WHERE version=35"
                ).fetchone()["n"],
                1,
            )
            self.assertEqual(
                c.execute("SELECT to_regclass('user_awareness_preferences') AS t").fetchone()["t"],
                "user_awareness_preferences",
            )
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM notes").fetchone()["n"],
                notes_before,
            )
            c.execute(
                "INSERT INTO user_awareness_preferences(user_id,opt_out) VALUES(%s,true)",
                (self.alice_id,),
            )
            # Re-running with the table present but the version row missing must
            # remain idempotent and preserve stored preferences.
            c.execute("DELETE FROM schema_migrations WHERE version=35")
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM schema_migrations WHERE version=35"
                ).fetchone()["n"],
                1,
            )
            self.assertTrue(
                c.execute(
                    "SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s",
                    (self.alice_id,),
                ).fetchone()["opt_out"]
            )
            cascade_id = str(uuid.uuid4())
            c.execute(
                "INSERT INTO app_users(id,username) VALUES(%s,%s)",
                (cascade_id, "cascade-" + cascade_id),
            )
            c.execute(
                "INSERT INTO user_awareness_preferences(user_id,opt_out) VALUES(%s,true)",
                (cascade_id,),
            )
            c.execute("DELETE FROM app_users WHERE id=%s", (cascade_id,))
            self.assertIsNone(
                c.execute(
                    "SELECT 1 FROM user_awareness_preferences WHERE user_id=%s",
                    (cascade_id,),
                ).fetchone()
            )

    def test_unauthenticated_returns_401_without_pii(self):
        with patch.object(access, "db", lambda: self.db().connection):
            client = TestClient(self.main.app, base_url=self.main.ORIGIN)
            self.addCleanup(client.close)
            get_response = client.get("/api/settings/awareness")
            self.assertEqual(get_response.status_code, 401)
            put_response = client.put(
                "/api/settings/awareness",
                json={"opt_out": True},
                headers={"Origin": self.main.ORIGIN, "X-CSRF": "synthetic"},
            )
            self.assertEqual(put_response.status_code, 401)
            for response in (get_response, put_response):
                self.assertEqual(response.json(), {"detail": "Login required"})
                for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                    self.assertNotIn(leaked, response.text)
        with self.db() as c:
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM user_awareness_preferences").fetchone()["n"],
                0,
            )

    def test_default_on_strict_validation_and_user_isolation(self):
        with patch.object(access, "db", lambda: self.db().connection):
            alice_client, alice_headers = self.client_for(self.alice_id, "csrf-alice")
            bob_client, bob_headers = self.client_for(self.bob_id, "csrf-bob")

            response = alice_client.get("/api/settings/awareness")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(
                response.json(),
                {"opt_out": False, "deployment_enabled": False, "scope": "editors_only"},
            )
            self.assertEqual(set(response.json()), {"opt_out", "deployment_enabled", "scope"})
            for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                self.assertNotIn(leaked, response.text)

            invalid_bodies = (
                {},
                {"opt_out": 1},
                {"opt_out": 0},
                {"opt_out": "true"},
                {"opt_out": "false"},
                {"opt_out": None},
                {"opt_out": True, "extra": False},
                {"opt_out": True, "display_name": "Alice Secret"},
            )
            for body in invalid_bodies:
                with self.subTest(body=body):
                    rejected = alice_client.put(
                        "/api/settings/awareness", json=body, headers=alice_headers
                    )
                    self.assertEqual(rejected.status_code, 400)
                    self.assertEqual(rejected.json(), {"detail": "Invalid awareness settings request"})
                    for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                        self.assertNotIn(leaked, rejected.text)
            with self.db() as c:
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM user_awareness_preferences"
                    ).fetchone()["n"],
                    0,
                )

            opted_out = alice_client.put(
                "/api/settings/awareness", json={"opt_out": True}, headers=alice_headers
            )
            self.assertEqual(opted_out.status_code, 200)
            self.assertEqual(
                opted_out.json(),
                {"opt_out": True, "deployment_enabled": False, "scope": "editors_only"},
            )
            self.assertEqual(set(opted_out.json()), {"opt_out", "deployment_enabled", "scope"})
            for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                self.assertNotIn(leaked, opted_out.text)

            # Bob reads only his own default (ON), independent of Alice's opt-out.
            bob_get = bob_client.get("/api/settings/awareness")
            self.assertEqual(bob_get.status_code, 200)
            self.assertEqual(
                bob_get.json(),
                {"opt_out": False, "deployment_enabled": False, "scope": "editors_only"},
            )
            bob_put = bob_client.put(
                "/api/settings/awareness", json={"opt_out": False}, headers=bob_headers
            )
            self.assertEqual(bob_put.status_code, 200)
            self.assertEqual(bob_put.json()["opt_out"], False)
            for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                self.assertNotIn(leaked, bob_get.text)
                self.assertNotIn(leaked, bob_put.text)

            # Bob cannot modify Alice through an extra field or spoofed identity.
            spoof = bob_client.put(
                "/api/settings/awareness",
                json={"opt_out": False, "user_id": self.alice_id},
                headers=bob_headers,
            )
            self.assertEqual(spoof.status_code, 400)
            self.assertNotIn(self.alice_id, spoof.text)
            with self.db() as c:
                rows = c.execute(
                    "SELECT user_id,opt_out,updated_at FROM user_awareness_preferences "
                    "ORDER BY user_id"
                ).fetchall()
                stored = {str(row["user_id"]): row["opt_out"] for row in rows}
                self.assertEqual(stored, {self.alice_id: True, self.bob_id: False})
                for row in rows:
                    self.assertIsNotNone(row["updated_at"])

            bob_opt_out = bob_client.put(
                "/api/settings/awareness", json={"opt_out": True}, headers=bob_headers
            )
            self.assertEqual(bob_opt_out.status_code, 200)
            self.assertTrue(bob_opt_out.json()["opt_out"])
            alice_back_on = alice_client.put(
                "/api/settings/awareness", json={"opt_out": False}, headers=alice_headers
            )
            self.assertEqual(alice_back_on.status_code, 200)
            self.assertFalse(alice_back_on.json()["opt_out"])
            with self.db() as c:
                rows = c.execute(
                    "SELECT user_id,opt_out FROM user_awareness_preferences ORDER BY user_id"
                ).fetchall()
                stored = {str(row["user_id"]): row["opt_out"] for row in rows}
                self.assertEqual(stored, {self.alice_id: False, self.bob_id: True})

    def test_put_malformed_and_non_object_json_returns_400(self):
        with patch.object(access, "db", lambda: self.db().connection):
            alice_client, alice_headers = self.client_for(self.alice_id, "csrf-alice")
            raw_bodies = (
                b"",
                b"{",
                b'{"opt_out":',
                b"\xff{\"opt_out\":true}",
                b"1",
                b'"yes"',
                b"[]",
                b"null",
                b"true",
                b"{}",
                b'{"opt_out": 0}',
                b'{"opt_out": 1}',
                b'{"opt_out": "true"}',
                b'{"opt_out": "false"}',
                b'{"opt_out": null}',
                b'{"opt_out": 1.0}',
                b'{"opt_out": true, "extra": false}',
                b'{"opt_out": true, "display_name": "Alice Secret"}',
            )
            for raw in raw_bodies:
                with self.subTest(raw=raw):
                    response = alice_client.put(
                        "/api/settings/awareness",
                        content=raw,
                        headers={**alice_headers, "content-type": "application/json"},
                    )
                    self.assertEqual(response.status_code, 400)
                    self.assertEqual(
                        response.json(),
                        {"detail": "Invalid awareness settings request"},
                    )
                    for leaked in ("Alice Secret", "Bob Secret", self.alice_id, self.bob_id):
                        self.assertNotIn(leaked, response.text)
            with self.db() as c:
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM user_awareness_preferences"
                    ).fetchone()["n"],
                    0,
                )

    def test_put_does_not_block_event_loop_while_waiting_on_policy_lock(self):
        app = FastAPI()
        awareness_api.register_awareness_api(
            app,
            lambda: {"scope": self.alice},
            lambda: {"scope": self.alice},
        )
        lock_acquired = threading.Event()
        release_lock = threading.Event()

        def hold_lock():
            with self.db() as c:
                c.execute("SELECT pg_advisory_xact_lock(%s)", (POLICY_LOCK,))
                lock_acquired.set()
                release_lock.wait(1.5)

        holder = threading.Thread(target=hold_lock, daemon=True)
        holder.start()
        self.assertTrue(lock_acquired.wait(5))

        async def scenario():
            lag = []
            started = time.monotonic()

            async def ticker():
                await asyncio.sleep(0.05)
                lag.append(time.monotonic() - started)

            ticker_task = asyncio.create_task(ticker())
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="https://example.invalid"
            ) as client:
                put_task = asyncio.create_task(
                    client.put("/api/settings/awareness", json={"opt_out": True})
                )
                deadline = time.monotonic() + 0.6
                while not lag and time.monotonic() < deadline:
                    await asyncio.sleep(0.01)
                self.assertTrue(lag, "event loop stalled while PUT waited on POLICY_LOCK")
                self.assertLess(lag[0], 0.35)
                self.assertFalse(put_task.done())
                release_lock.set()
                response = await put_task
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["opt_out"], True)
            await ticker_task

        try:
            asyncio.run(scenario())
        finally:
            release_lock.set()
            holder.join(5)
        self.assertFalse(holder.is_alive())
        with self.db() as c:
            self.assertTrue(
                c.execute(
                    "SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s",
                    (self.alice_id,),
                ).fetchone()["opt_out"]
            )

    def test_overlapping_put_reconciliation_converges_to_latest_commit(self):
        class AllowEditors:
            def __call__(self, request):
                return AuthorizationDecision(
                    allowed=True,
                    can_read=True,
                    can_write=True,
                    role="editor",
                    session_active=True,
                    access_version=1,
                )

        epoch = str(uuid.uuid4())
        alice_actor = AwarenessActor(
            tenant_id=awareness_api.AWARENESS_TENANT_ID,
            workspace_id=DEFAULT,
            note_id=self.nid,
            epoch=epoch,
            user_id=self.alice_id,
            session_id="alice-session",
            connection_id="alice-tab",
            display_name="Alice",
        )
        frame = {"type": "awareness", "version": 1, "epoch": epoch, "state": "active"}

        for first_opt_out, second_opt_out in ((True, False), (False, True)):
            with self.subTest(first=first_opt_out, second=second_opt_out):
                registry = EphemeralAwarenessRegistry(
                    AllowEditors(),
                    config=AwarenessConfig(enabled=True),
                )
                registry.opt_in(alice_actor, display_name="Editor Alias")
                registry.publish(alice_actor, frame)
                self.assertEqual(registry.active_count(), 1)

                app = FastAPI()
                awareness_api.register_awareness_api(
                    app,
                    lambda: {"scope": self.alice},
                    lambda: {"scope": self.alice},
                    registry=registry,
                )
                endpoint = next(
                    route.endpoint
                    for route in app.routes
                    if getattr(route, "name", None) == "update_awareness_settings"
                )
                first_committed = threading.Event()
                second_done = threading.Event()
                labels = threading.local()
                original_mutation = workspace_api.mutation

                @contextlib.contextmanager
                def ordered_mutation(scope, admin=False):
                    label = getattr(labels, "label", "")
                    with original_mutation(scope, admin) as c:
                        yield c
                    if label == "first":
                        first_committed.set()
                        self.assertTrue(second_done.wait(5))

                results = {}
                errors = []

                def run(label, value):
                    labels.label = label
                    try:
                        if label == "second":
                            self.assertTrue(first_committed.wait(5))
                        results[label] = endpoint(
                            row={"scope": self.alice},
                            body={"opt_out": value},
                        )
                    except BaseException as exc:
                        errors.append((label, exc))
                    finally:
                        if label == "second":
                            second_done.set()

                with patch.object(awareness_api, "mutation", ordered_mutation):
                    first = threading.Thread(
                        target=run, args=("first", first_opt_out), daemon=True
                    )
                    second = threading.Thread(
                        target=run, args=("second", second_opt_out), daemon=True
                    )
                    first.start()
                    second.start()
                    first.join(10)
                    second.join(10)
                self.assertFalse(first.is_alive())
                self.assertFalse(second.is_alive())
                self.assertEqual(errors, [])
                self.assertTrue(first_committed.is_set())
                for label in ("first", "second"):
                    self.assertEqual(
                        results[label],
                        {
                            "opt_out": second_opt_out,
                            "deployment_enabled": False,
                            "scope": "editors_only",
                        },
                    )
                preference = registry.get_preference(alice_actor)
                self.assertEqual(preference.opt_out, second_opt_out)
                self.assertEqual(preference.display_name, "Editor Alias")
                self.assertEqual(
                    registry.active_count(),
                    0 if second_opt_out else 1,
                )
                self.assertEqual(
                    set(registry._consents),
                    {(awareness_api.AWARENESS_TENANT_ID, self.alice_id)},
                )
                with self.db() as c:
                    row = c.execute(
                        "SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s",
                        (self.alice_id,),
                    ).fetchone()
                    self.assertEqual(row["opt_out"], second_opt_out)

    def test_opt_out_true_immediately_purges_registry_across_tabs(self):
        workspace_id = DEFAULT
        note_one = self.nid
        note_two = str(uuid.uuid4())
        epoch_one = str(uuid.uuid4())
        epoch_two = str(uuid.uuid4())
        grants = {
            (note_one, epoch_one, self.alice_id): ("editor", True),
            (note_two, epoch_two, self.alice_id): ("editor", True),
            (note_one, epoch_one, self.bob_id): ("editor", True),
        }

        class StrictAuthorizer:
            def __call__(self, request):
                if request.user_id == "viewer-user":
                    return AuthorizationDecision(
                        allowed=True,
                        can_read=True,
                        can_write=False,
                        role="viewer",
                        session_active=True,
                        access_version=1,
                    )
                role, can_write = grants.get(
                    (request.note_id, request.epoch, request.user_id), ("none", False)
                )
                if role == "none":
                    return AuthorizationDecision(
                        allowed=False,
                        session_active=True,
                        access_version=1,
                    )
                return AuthorizationDecision(
                    allowed=True,
                    can_read=True,
                    can_write=can_write,
                    role=role,
                    session_active=True,
                    access_version=1,
                )

        registry = EphemeralAwarenessRegistry(
            StrictAuthorizer(),
            config=AwarenessConfig(enabled=True),
        )

        def actor(user_id, note_id, epoch, session_id, connection_id, display_name):
            return AwarenessActor(
                tenant_id=awareness_api.AWARENESS_TENANT_ID,
                workspace_id=workspace_id,
                note_id=note_id,
                epoch=epoch,
                user_id=user_id,
                session_id=session_id,
                connection_id=connection_id,
                display_name=display_name,
            )

        def frame(epoch, clock):
            return {
                "type": "awareness",
                "version": 1,
                "epoch": epoch,
                "state": "active",
                "selection": {
                    "root": "body",
                    "anchor": {"kind": "item", "client": 7, "clock": clock, "assoc": -1},
                    "head": {"kind": "item", "client": 7, "clock": clock + 1, "assoc": 0},
                },
            }

        alice_tab_one_note_one = actor(
            self.alice_id, note_one, epoch_one, "alice-session", "alice-tab-1", "Alice"
        )
        alice_tab_two_note_one = actor(
            self.alice_id, note_one, epoch_one, "alice-session", "alice-tab-2", "Alice"
        )
        alice_tab_one_note_two = actor(
            self.alice_id, note_two, epoch_two, "alice-session", "alice-tab-3", "Alice"
        )
        bob_note_one = actor(
            self.bob_id, note_one, epoch_one, "bob-session", "bob-tab-1", "Bob"
        )
        registry.opt_in(alice_tab_one_note_one, display_name="Editor Alias")
        registry.publish(alice_tab_one_note_one, frame(epoch_one, 1))
        registry.publish(alice_tab_two_note_one, frame(epoch_one, 2))
        registry.publish(alice_tab_one_note_two, frame(epoch_two, 3))
        registry.publish(bob_note_one, frame(epoch_one, 4))
        self.assertEqual(registry.active_count(), 4)

        app = FastAPI()
        awareness_api.register_awareness_api(
            app,
            lambda: {"scope": self.alice},
            lambda: {"scope": self.alice},
            registry=registry,
        )
        client = TestClient(app)
        self.addCleanup(client.close)
        observed_lock_free = []
        original_opt_out = registry.opt_out

        def observe_purge(actor_arg):
            with self.db() as other:
                ok = other.execute(
                    "SELECT pg_try_advisory_xact_lock(%s) AS ok", (POLICY_LOCK,)
                ).fetchone()["ok"]
            observed_lock_free.append(ok)
            return original_opt_out(actor_arg)

        with patch.object(registry, "opt_out", side_effect=observe_purge):
            result = client.put("/api/settings/awareness", json={"opt_out": True})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(
            result.json(),
            {"opt_out": True, "deployment_enabled": False, "scope": "editors_only"},
        )
        # POLICY_LOCK was released before the registry purge hook ran.
        self.assertEqual(observed_lock_free, [True])
        # All Alice tabs/documents were purged immediately; Bob's presence remains.
        self.assertEqual(registry.active_count(), 1)
        self.assertEqual(len(registry.read_snapshot(bob_note_one)["participants"]), 1)
        self.assertTrue(registry.get_preference(alice_tab_one_note_one).opt_out)
        with self.assertRaises(AwarenessError) as blocked:
            registry.publish(alice_tab_one_note_one, frame(epoch_one, 5))
        self.assertEqual(blocked.exception.code, "consent_required")
        with self.db() as c:
            self.assertTrue(
                c.execute(
                    "SELECT opt_out FROM user_awareness_preferences WHERE user_id=%s",
                    (self.alice_id,),
                ).fetchone()["opt_out"]
            )

        with patch.object(registry, "opt_out") as purge_mock:
            back_on = client.put("/api/settings/awareness", json={"opt_out": False})
        self.assertEqual(back_on.status_code, 200)
        self.assertEqual(
            back_on.json(),
            {"opt_out": False, "deployment_enabled": False, "scope": "editors_only"},
        )
        purge_mock.assert_not_called()
        preference = registry.get_preference(alice_tab_one_note_one)
        self.assertFalse(preference.opt_out)
        self.assertEqual(preference.display_name, "Editor Alias")
        registry.subscribe(bob_note_one)
        republished = registry.publish(alice_tab_one_note_one, frame(epoch_one, 5))
        self.assertEqual(republished.action, "upsert")
        self.assertEqual(republished.participant.display_name, "Editor Alias")
        self.assertEqual(
            republished.fanout.deliveries[0].payload["participant"]["display_name"],
            "Editor Alias",
        )
        self.assertEqual(registry.active_count(), 2)
        snapshot = registry.read_snapshot(bob_note_one)
        self.assertIn(
            "Editor Alias",
            [participant.get("display_name") for participant in snapshot["participants"]],
        )
        redundant = client.put("/api/settings/awareness", json={"opt_out": False})
        self.assertEqual(redundant.status_code, 200)
        redundant_pref = registry.get_preference(alice_tab_one_note_one)
        self.assertFalse(redundant_pref.opt_out)
        self.assertEqual(redundant_pref.display_name, "Editor Alias")

        viewer = actor(
            "viewer-user", note_one, epoch_one, "viewer-session", "viewer-tab", "Viewer"
        )
        with self.assertRaises(AwarenessError) as denied:
            registry.publish(viewer, frame(epoch_one, 6))
        self.assertEqual(denied.exception.code, "forbidden_viewer")

        disabled_registry = EphemeralAwarenessRegistry(
            StrictAuthorizer(),
            config=AwarenessConfig(),
        )
        disabled_app = FastAPI()
        awareness_api.register_awareness_api(
            disabled_app,
            lambda: {"scope": self.alice},
            lambda: {"scope": self.alice},
            registry=disabled_registry,
        )
        disabled_client = TestClient(disabled_app)
        self.addCleanup(disabled_client.close)
        disabled_put = disabled_client.put(
            "/api/settings/awareness", json={"opt_out": False}
        )
        self.assertEqual(disabled_put.status_code, 200)
        self.assertFalse(disabled_put.json()["deployment_enabled"])
        self.assertFalse(disabled_registry.enabled)
        with self.assertRaises(AwarenessError) as disabled:
            disabled_registry.publish(alice_tab_one_note_one, frame(epoch_one, 7))
        self.assertEqual(disabled.exception.code, "awareness_disabled")

    def test_env_gate_controls_settings_get_and_put_dynamically(self):
        with patch.object(access, "db", lambda: self.db().connection):
            alice_client, alice_headers = self.client_for(
                self.alice_id, "csrf-env-gate"
            )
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
            for value, expected in cases:
                with self.subTest(value=value), awareness_enabled_env(value):
                    read = alice_client.get("/api/settings/awareness")
                    self.assertEqual(read.status_code, 200)
                    self.assertEqual(
                        read.json(),
                        {
                            "opt_out": False,
                            "deployment_enabled": expected,
                            "scope": "editors_only",
                        },
                    )
                    wrote = alice_client.put(
                        "/api/settings/awareness",
                        json={"opt_out": False},
                        headers=alice_headers,
                    )
                    self.assertEqual(wrote.status_code, 200)
                    self.assertEqual(
                        wrote.json(),
                        {
                            "opt_out": False,
                            "deployment_enabled": expected,
                            "scope": "editors_only",
                        },
                    )

    def test_live_gate_rejects_cross_workspace_direct_share(self):
        other_workspace = "00000000-0000-4000-8000-0000000000ab"
        charlie_id = str(uuid.uuid4())
        cookie = secrets.token_hex(16)
        with self.db() as c:
            c.execute(
                "INSERT INTO workspaces(id,name) VALUES(%s,%s)",
                (other_workspace, "Other workspace"),
            )
            c.execute(
                "INSERT INTO app_users(id,username,display_name) VALUES(%s,%s,%s)",
                (charlie_id, "charlie", "Charlie Secret"),
            )
            c.execute(
                "INSERT INTO workspace_members VALUES(%s,%s,'editor')",
                (other_workspace, charlie_id),
            )
            c.execute(
                "INSERT INTO note_shares(note_id,user_id,role,created_by) "
                "VALUES(%s,%s,'editor',%s)",
                (self.nid, charlie_id, self.alice_id),
            )
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (self.main.digest(cookie), "csrf-charlie", charlie_id),
            )
        gate = collaboration_awareness_ws.LiveAwarenessGate()
        session_id = hashlib.sha256(cookie.encode()).hexdigest()
        with self.db() as c:
            # A direct share alone would include the note under the wrong
            # workspace; the gate must require note.workspace_id equality.
            self.assertIn(
                self.nid,
                AccessScope(Principal(charlie_id, other_workspace)).ids(c, "write"),
            )
        self.assertIsNone(gate.resolve(cookie, None, self.nid))
        self.assertIsNone(gate.resolve(cookie, other_workspace.upper(), self.nid))
        self.assertIsNone(gate.resolve(cookie, other_workspace, self.nid))
        identity = gate.resolve(cookie, DEFAULT, self.nid)
        self.assertIsNotNone(identity)
        assert identity is not None
        self.assertEqual(identity.workspace_id, DEFAULT)
        self.assertEqual(identity.note_id, self.nid)
        forged = collaboration_awareness_ws.ConnectionIdentity(
            user_id=charlie_id,
            workspace_id=other_workspace,
            note_id=self.nid,
            epoch=identity.epoch,
            session_id=session_id,
        )
        self.assertIsNone(gate.check_connection(forged))
        self.assertIsNotNone(gate.check_connection(identity))
        request = dict(
            tenant_id=collaboration_awareness_ws.TENANT_ID,
            note_id=self.nid,
            epoch=identity.epoch,
            user_id=charlie_id,
            session_id=session_id,
            connection_id="aw_test",
            action="publish",
        )
        wrong = gate.authorize(
            AuthorizationRequest(workspace_id=other_workspace, **request)
        )
        self.assertFalse(wrong.allowed)
        right = gate.authorize(AuthorizationRequest(workspace_id=DEFAULT, **request))
        self.assertTrue(right.allowed)
        self.assertTrue(right.can_read)
        self.assertTrue(right.can_write)
        self.assertEqual(right.role, "editor")


if __name__ == "__main__":
    unittest.main()
