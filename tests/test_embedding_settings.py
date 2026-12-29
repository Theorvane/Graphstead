"""Isolated PostgreSQL tests for embedding settings, custody, and generation guard."""
from __future__ import annotations

import contextlib
import io
import json
import logging
import os
import pathlib
import socket
import unittest
from unittest.mock import patch

from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException
from psycopg.errors import CheckViolation

from app import embedding_api, workspace_api
from app.infra import embedding_provider as provider
from app.access import AccessScope
from app.domain.access import Principal
from app.llm.embedding_config import (
    EXTERNAL_BACKEND,
    LIVE_EMBEDDING_HTTP_ENABLED,
    MINILM_BACKEND,
    MINILM_DIMENSION,
    MINILM_MODEL,
    MINILM_PROVIDER,
)
from app.llm.local_custody import (
    MASTER_KEY_ENV,
    PREVIOUS_MASTER_KEY_ENV,
    EncryptedSecret,
    decrypt_secret,
    scrub_bytearray,
)
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


class EmbeddingSettingsSQL(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.patches.enter_context(patch.object(embedding_api, 'db', self.db))
        self.patches.enter_context(patch.object(workspace_api, 'db', self.db))
        self.key = Fernet.generate_key().decode('ascii')
        self.patches.enter_context(patch.dict(os.environ, {MASTER_KEY_ENV: self.key}))
        app = FastAPI()
        embedding_api.register_embedding_api(app, lambda: None, lambda: None)
        self.routes = {r.name: r.endpoint for r in app.routes}
        self.viewer_id = '00000000-0000-0000-0000-000000000101'
        self.editor_id = '00000000-0000-0000-0000-000000000102'
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s),(%s,%s)',
                      (self.viewer_id, 'synthetic-viewer', self.editor_id, 'synthetic-editor'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer'),(%s,%s,'editor')",
                      (DEFAULT, self.viewer_id, DEFAULT, self.editor_id))
        self.viewer = AccessScope(Principal(self.viewer_id, DEFAULT))
        self.editor = AccessScope(Principal(self.editor_id, DEFAULT))

    def get(self, scope=None):
        return self.routes['get_embedding_settings']({'scope': scope or self.scope})

    def put(self, body, scope=None):
        return self.routes['update_embedding_settings'](body, {'scope': scope or self.scope})

    def row(self, wid=DEFAULT):
        with self.db() as c:
            return c.execute('SELECT * FROM embedding_settings WHERE workspace_id=%s', (wid,)).fetchone()

    def access_version(self):
        with self.db() as c:
            return c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']

    def set_active_fingerprint(self, fingerprint):
        with self.db() as c:
            row = c.execute(
                'SELECT g.id FROM index_generations g JOIN index_generation_heads h '
                'ON h.generation_id=g.id WHERE h.workspace_id=%s',
                (DEFAULT,),
            ).fetchone()
            if row:
                c.execute('UPDATE index_generations SET model_version=%s WHERE id=%s',
                          (fingerprint, row['id']))
            else:
                c.execute(
                    "INSERT INTO index_generations(id,workspace_id,model_version,status,published) "
                    "VALUES('00000000-0000-0000-0000-000000000777',%s,%s,'published',now())",
                    (DEFAULT, fingerprint),
                )
                c.execute('INSERT INTO index_generation_heads VALUES(%s,%s)',
                          (DEFAULT, '00000000-0000-0000-0000-000000000777'))

    def external_body(self, **changes):
        body = {
            'backend': EXTERNAL_BACKEND,
            'external_enabled': True,
            'provider': 'iamrouter',
            'base_url': 'https://router.invalid/v1',
            'model': 'synthetic-embedding-model',
            'dimension': 384,
            'api_key': 'synthetic-secret-api-key',
            'allow_loopback': False,
        }
        body.update(changes)
        return body

    def approve(self, *, base_url='https://router.invalid/v1', provider_name='iamrouter',
                model='synthetic-embedding-model', approved=True, revoked=False,
                expires_seconds=86400, requests_per_minute=60, bytes_per_day=1048576,
                tokenizer_sha256='a' * 64, approval_id=None):
        import uuid as _uuid
        from datetime import datetime, timedelta, timezone as _tz
        aid = approval_id or str(_uuid.uuid4())
        destination = base_url.rstrip('/') + '/embeddings'
        expires = datetime.now(_tz.utc) + timedelta(seconds=expires_seconds)
        with self.db() as c:
            c.execute(
                '''INSERT INTO embedding_approvals(
                     id,destination_url,provider,model,tokenizer_sha256,policy_version,
                     approved,expires_at,revoked_at,requests_per_minute,bytes_per_day
                   ) VALUES(%s,%s,%s,%s,%s,1,%s,%s,%s,%s,%s)
                   ON CONFLICT(destination_url) DO UPDATE SET
                     provider=excluded.provider, model=excluded.model,
                     tokenizer_sha256=excluded.tokenizer_sha256,
                     approved=excluded.approved, expires_at=excluded.expires_at,
                     revoked_at=excluded.revoked_at,
                     requests_per_minute=excluded.requests_per_minute,
                     bytes_per_day=excluded.bytes_per_day
                   RETURNING id''',
                (aid, destination, provider_name, model, tokenizer_sha256,
                 approved, expires, datetime.now(_tz.utc) if revoked else None,
                 requests_per_minute, bytes_per_day),
            ).fetchone()
        with self.db() as c:
            row = c.execute('SELECT id FROM embedding_approvals WHERE destination_url=%s', (destination,)).fetchone()
            return str(row['id'])

    def configured_fingerprint(self):
        with self.db() as c:
            row, config = embedding_api._settings_state(c, DEFAULT)
            from app.llm.embedding_config import embedding_generation_fingerprint
            return embedding_generation_fingerprint(config)

    def test_migration_34_fresh_upgrade_trigger_and_idempotence(self):
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=34').fetchone()['n'],
                1,
            )
            self.assertEqual(
                c.execute("SELECT to_regclass('embedding_settings') AS t").fetchone()['t'],
                'embedding_settings',
            )
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                          "AND tgrelid='embedding_settings'::regclass").fetchone()['n'],
                1,
            )
            # Plaintext-looking key material is rejected by the schema constraint.
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''INSERT INTO embedding_settings(
                             workspace_id,backend,external_enabled,provider,base_url,model,
                             dimension,api_key_ciphertext,api_key_version,api_key_key_id,
                             api_key_present)
                           VALUES(%s,'external_api',true,'iamrouter','https://router.invalid/v1',
                                  'm',384,'plaintext-key',1,'',true)''',
                        (DEFAULT,),
                    )
            # Simulate an existing migration-33 database: remove only version 34 artifacts.
            c.execute('DROP TABLE embedding_settings')
            c.execute('DELETE FROM schema_migrations WHERE version=34')
            notes_before = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
        with self.db() as c:
            migrate(c)
        # Re-running the real migration entry must also be idempotent.
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=34').fetchone()['n'],
                1,
            )
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], notes_before)
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                          "AND tgrelid='embedding_settings'::regclass").fetchone()['n'],
                1,
            )
        before = self.access_version()
        with self.db() as c:
            c.execute('INSERT INTO embedding_settings(workspace_id) VALUES(%s)', (DEFAULT,))
        after_insert = self.access_version()
        self.assertGreater(after_insert, before)
        with self.db() as c:
            c.execute("UPDATE embedding_settings SET updated_at=now() WHERE workspace_id=%s", (DEFAULT,))
        after_update = self.access_version()
        self.assertGreater(after_update, after_insert)
        with self.db() as c:
            c.execute('DELETE FROM embedding_settings WHERE workspace_id=%s', (DEFAULT,))
        self.assertGreater(self.access_version(), after_update)

    def test_default_minilm_and_owner_only_access(self):
        result = self.get()
        self.assertEqual(result['backend'], MINILM_BACKEND)
        self.assertEqual(result['provider'], MINILM_PROVIDER)
        self.assertEqual(result['model'], MINILM_MODEL)
        self.assertEqual(result['dimension'], MINILM_DIMENSION)
        self.assertFalse(result['external_enabled'])
        self.assertFalse(result['api_key_present'])
        self.assertIsNone(result['api_key_version'])
        self.assertFalse(result['allow_loopback'])
        self.assertEqual(result['base_url'], '')
        self.assertEqual(result['base_url_host'], '')
        self.assertFalse(result['requires_generation_cutover'])
        self.assertFalse(result['live_http_enabled'])
        self.assertEqual(result['live_http_enabled'], provider.external_http_enabled())
        with patch.dict(os.environ, {'LIVE_EMBEDDING_HTTP_ENABLED': '1'}):
            self.assertTrue(provider.external_http_enabled())
        for value in ('', '0', 'true', 'yes', ' 1', '1 '):
            with patch.dict(os.environ, {'LIVE_EMBEDDING_HTTP_ENABLED': value}):
                self.assertFalse(provider.external_http_enabled())
        self.assertIsNone(self.row())

        for scope in (self.viewer, self.editor):
            with self.assertRaises(HTTPException) as caught:
                self.get(scope)
            self.assertEqual(caught.exception.status_code, 403)
            with self.assertRaises(HTTPException) as caught:
                self.put({'backend': MINILM_BACKEND}, scope)
            self.assertEqual(caught.exception.status_code, 403)

        saved = self.put({'backend': MINILM_BACKEND})
        self.assertEqual(saved, result)
        stored = self.row()
        self.assertEqual(stored['backend'], MINILM_BACKEND)
        self.assertFalse(stored['api_key_present'])
        self.assertEqual(stored['api_key_ciphertext'], '')
        self.assertEqual(str(stored['updated_by']), OWNER)

    def test_external_validation_ssrf_and_explicit_dimension(self):
        with self.assertRaises(HTTPException) as caught:
            self.put(self.external_body(external_enabled=False))
        self.assertEqual((caught.exception.status_code, caught.exception.detail),
                         (400, 'embedding_external_disabled'))
        self.assertIsNone(self.row())

        cases = [
            ({'dimension': 1024}, 'embedding_dimension_invalid'),
            ({'dimension': 1536}, 'embedding_dimension_invalid'),
            ({'model': ''}, 'embedding_model_invalid'),
            ({'model': 'bad model'}, 'embedding_model_invalid'),
            ({'provider': 'minilm'}, 'embedding_provider_invalid'),
            ({'dimension': None}, 'embedding_dimension_invalid'),
            ({'dimension': 0}, 'embedding_dimension_invalid'),
            ({'dimension': 16385}, 'embedding_dimension_invalid'),
            ({'dimension': True}, 'embedding_dimension_invalid'),
            ({'allow_loopback': True}, 'embedding_endpoint_blocked'),
            ({'base_url': 'http://router.invalid/v1'}, 'embedding_base_url_invalid'),
            ({'base_url': 'https://user:pass@router.invalid/v1'}, 'embedding_base_url_invalid'),
            ({'base_url': 'https://router.invalid/v1?key=secret'}, 'embedding_base_url_invalid'),
            ({'base_url': 'https://router.invalid/other'}, 'embedding_base_url_invalid'),
            ({'base_url': 'https://127.0.0.1/v1'}, 'embedding_endpoint_blocked'),
            ({'base_url': 'https://10.0.0.8/v1'}, 'embedding_endpoint_blocked'),
            ({'base_url': 'https://169.254.169.254/v1'}, 'embedding_endpoint_blocked'),
            ({'base_url': 'https://[::ffff:127.0.0.1]/v1'}, 'embedding_endpoint_blocked'),
            ({'api_key': ''}, 'embedding_api_key_invalid'),
            ({'api_key': 'has\nnewline'}, 'embedding_api_key_invalid'),
            ({'api_key': None}, 'embedding_api_key_required'),
            ({'clear_api_key': True, 'api_key': None}, 'embedding_api_key_required'),
            ({'unexpected': 1}, 'embedding_configuration_invalid'),
        ]
        for changes, detail in cases:
            with self.subTest(changes=changes):
                with self.assertRaises(HTTPException) as caught:
                    self.put(self.external_body(**changes))
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.detail, detail)
                self.assertIsNone(self.row())

        # No operator-provisioned approval means no save and no auto-approval.
        with self.assertRaises(HTTPException) as caught:
            self.put(self.external_body(dimension=384, model='embed-384'))
        self.assertEqual(caught.exception.detail, 'embedding_approval_required')
        self.assertIsNone(self.row())
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM embedding_approvals').fetchone()['n'], 0)

        # Unapproved, revoked and expired approvals are rejected without mutation.
        for kwargs, detail in (
            ({'approved': False}, 'embedding_approval_required'),
            ({'revoked': True}, 'embedding_approval_required'),
            ({'expires_seconds': -5}, 'embedding_approval_required'),
            ({'model': 'other-model'}, 'embedding_approval_required'),
        ):
            with self.subTest(approval=kwargs):
                self.approve(base_url='https://router.invalid/v1',
                             model=kwargs.pop('model', 'embed-384'), **kwargs)
                with self.assertRaises(HTTPException) as caught:
                    self.put(self.external_body(dimension=384, model='embed-384'))
                self.assertEqual(caught.exception.detail, detail)
                self.assertIsNone(self.row())

        approval_id = self.approve(base_url='https://router.invalid/v1', model='embed-384')
        saved = self.put(self.external_body(dimension=384, model='embed-384'))
        self.assertEqual((saved['backend'], saved['model'], saved['dimension']),
                         (EXTERNAL_BACKEND, 'embed-384', 384))
        self.assertEqual(saved['approval_id'], approval_id)
        self.assertEqual(saved['config_version'], 1)
        self.assertTrue(saved['api_key_present'])
        self.assertEqual(saved['api_key_version'], 1)
        self.assertFalse(saved['allow_loopback'])

        # Explicit allow_loopback is rejected for provider execution.
        with self.assertRaises(HTTPException) as caught:
            self.put(self.external_body(base_url='https://localhost:8443/v1',
                                        model='embed-local', allow_loopback=True))
        self.assertEqual(caught.exception.detail, 'embedding_endpoint_blocked')

    def test_missing_encryption_key_503_without_mutation(self):
        self.approve()
        saved = self.put(self.external_body())
        before = dict(self.row())
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop(MASTER_KEY_ENV, None)
            for body in (self.external_body(api_key='replacement-secret'),
                         {**self.external_body(), 'api_key': None}):
                with self.subTest(body_key=body.get('api_key')):
                    with self.assertRaises(HTTPException) as caught:
                        self.put(body)
                    self.assertEqual(caught.exception.status_code, 503)
                    self.assertEqual(caught.exception.detail, 'llm_encryption_key_unavailable')
                    self.assertNotIn('replacement-secret', str(caught.exception))
                    self.assertNotIn('synthetic-secret-api-key', str(caught.exception))
                    self.assertEqual(dict(self.row()), before)
        # Local MiniLM remains savable without an external encryption key.
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop(MASTER_KEY_ENV, None)
            cleared = self.put({'backend': MINILM_BACKEND})
        self.assertEqual(cleared['backend'], MINILM_BACKEND)
        self.assertFalse(cleared['api_key_present'])

    def test_encrypted_storage_versioning_and_no_secret_leakage(self):
        self.approve()
        plaintext = 'synthetic-super-secret-key-0123456789'
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        root = logging.getLogger()
        root.addHandler(handler)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            saved = self.put(self.external_body(api_key=plaintext))
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)
        serialized = json.dumps(saved)
        self.assertNotIn(plaintext, serialized)
        stored = self.row()
        ciphertext = stored['api_key_ciphertext']
        self.assertTrue(ciphertext.startswith('enc:v1:'))
        self.assertNotIn(plaintext, ciphertext)
        self.assertNotIn(plaintext, json.dumps(stored, default=str))
        self.assertNotIn(ciphertext, serialized)
        self.assertNotIn(plaintext, stream.getvalue())
        self.assertNotIn(ciphertext, stream.getvalue())
        self.assertEqual(stored['api_key_version'], 1)
        self.assertTrue(stored['api_key_present'])
        self.assertRegex(stored['api_key_key_id'], r'^sha256:[0-9a-f]{16}$')
        fetched = self.get()
        fetched_json = json.dumps(fetched)
        self.assertNotIn(plaintext, fetched_json)
        self.assertNotIn(ciphertext, fetched_json)
        envelope = EncryptedSecret(
            key_id=stored['api_key_key_id'],
            version=stored['api_key_version'],
            ciphertext=ciphertext,
            updated_at=embedding_api._utc_iso(stored['updated_at']),
        )
        decrypted = decrypt_secret(envelope)
        try:
            self.assertEqual(bytes(decrypted), plaintext.encode('utf-8'))
        finally:
            scrub_bytearray(decrypted)
        # Replacing increments envelope version and never echoes either key on errors.
        replacement = 'synthetic-replacement-secret-key'
        updated = self.put(self.external_body(api_key=replacement))
        self.assertEqual(updated['api_key_version'], 2)
        self.assertNotIn(replacement, json.dumps(updated))
        with self.assertRaises(HTTPException) as caught:
            self.put(self.external_body(api_key=replacement, base_url='http://router.invalid/v1'))
        self.assertEqual(caught.exception.status_code, 400)
        self.assertNotIn(replacement, str(caught.exception))
        self.assertEqual(self.row()['api_key_version'], 2)
        # Switching back to MiniLM clears encrypted key metadata.
        local = self.put({'backend': MINILM_BACKEND})
        self.assertFalse(local['api_key_present'])
        stored = self.row()
        self.assertEqual(stored['api_key_ciphertext'], '')
        self.assertIsNone(stored['api_key_version'])
        self.assertEqual(stored['api_key_key_id'], '')
        self.assertFalse(stored['api_key_present'])

    def test_generation_compatibility_flags_match_and_mismatch(self):
        self.set_active_fingerprint(MINILM_MODEL + ':fastembed0.10.0:dim384:cpu')
        local = self.get()
        self.assertTrue(local['active_generation_compatible'])
        self.assertFalse(local['requires_generation_cutover'])
        self.assertEqual(local['compatibility_reason'], 'compatible')

        self.set_active_fingerprint(MINILM_MODEL + ':fastembed0.10.0:dim768:cpu')
        mismatch = self.get()
        self.assertFalse(mismatch['active_generation_compatible'])
        self.assertTrue(mismatch['requires_generation_cutover'])
        self.assertEqual(mismatch['compatibility_reason'], 'generation_switch_required')

        self.set_active_fingerprint('uninitialized')
        no_active = self.get()
        self.assertTrue(no_active['active_generation_compatible'])
        self.assertFalse(no_active['requires_generation_cutover'])
        self.assertEqual(no_active['compatibility_reason'], 'no_active_generation')

        approval_id = self.approve()
        saved = self.put(self.external_body(dimension=384))
        descriptor = self.configured_fingerprint()
        self.assertTrue(descriptor.startswith('external_api:v1:sha256:'))
        self.assertNotIn('synthetic-secret-api-key', descriptor)
        self.set_active_fingerprint(descriptor)
        saved = self.get()
        self.assertTrue(saved['active_generation_compatible'])
        self.assertFalse(saved['requires_generation_cutover'])
        self.assertEqual(saved['compatibility_reason'], 'compatible')
        self.approve(model='other-embedding-model')
        changed = self.put(self.external_body(model='other-embedding-model', api_key=None))
        self.assertFalse(changed['active_generation_compatible'])
        self.assertTrue(changed['requires_generation_cutover'])
        self.assertEqual(changed['compatibility_reason'], 'generation_switch_required')

    def test_saved_key_reuse_requires_readable_custody_envelope(self):
        self.approve()
        self.put(self.external_body())
        before_row = dict(self.row())
        before_access = self.access_version()
        other_key = Fernet.generate_key().decode('ascii')
        with patch.dict(os.environ, {MASTER_KEY_ENV: other_key}, clear=False):
            os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
            with self.assertRaises(HTTPException) as caught:
                self.put({**self.external_body(model='changed-model'), 'api_key': None})
            self.assertEqual(caught.exception.status_code, 503)
            self.assertEqual(caught.exception.detail, 'llm_credential_unreadable')
            self.assertEqual(dict(self.row()), before_row)
            self.assertEqual(self.access_version(), before_access)

            # The documented previous-key path still permits reuse during rotation.
            self.approve(model='previous-key-model')
            with patch.dict(os.environ, {PREVIOUS_MASTER_KEY_ENV: self.key}):
                reused = self.put({**self.external_body(model='previous-key-model'), 'api_key': None})
            self.assertEqual(reused['model'], 'previous-key-model')
            self.assertEqual(reused['api_key_version'], 1)
            self.assertEqual(reused['api_key_present'], True)

            # Explicit replacement under the new current key and MiniLM recovery succeed.
            self.approve(model='replacement-model')
            replaced = self.put(self.external_body(model='replacement-model', api_key='new-secret-key'))
            self.assertEqual(replaced['api_key_version'], 2)
            self.assertTrue(replaced['api_key_present'])
            cleared = self.put({'backend': MINILM_BACKEND})
            self.assertEqual(cleared['backend'], MINILM_BACKEND)
            self.assertFalse(cleared['api_key_present'])
            self.assertEqual(self.row()['api_key_ciphertext'], '')

    def test_policy_lock_is_sql_only_and_never_calls_network(self):
        source = pathlib.Path(embedding_api.__file__).read_text()
        for forbidden in ('import httpx', 'import requests', 'urllib.request', 'import socket'):
            self.assertNotIn(forbidden, source)
        held_locks = []
        original = workspace_api.mutation

        @contextlib.contextmanager
        def observing_mutation(scope, admin=True):
            with original(scope, admin) as c:
                with self.db() as other:
                    got = other.execute(
                        'SELECT pg_try_advisory_xact_lock(%s) AS ok', (POLICY_LOCK,)
                    ).fetchone()['ok']
                held_locks.append(got)
                yield c

        with patch.object(embedding_api, 'mutation', observing_mutation), \
                patch.object(socket, 'socket', side_effect=AssertionError('network used')), \
                patch.object(socket, 'getaddrinfo', side_effect=AssertionError('dns used')):
            self.approve()
            saved = self.put(self.external_body())
            fetched = self.get()
        self.assertEqual(held_locks, [False])
        self.assertTrue(saved['api_key_present'])
        self.assertFalse(fetched['live_http_enabled'])


    def test_tampered_saved_ciphertext_fails_closed_503_without_mutation(self):
        # The retained-key PUT readability check is a custody-format check only:
        # no HTTP, no inference, and unreadable/tampered ciphertext fails 503
        # before any settings mutation or approval binding.
        self.approve()
        saved = self.put(self.external_body())
        self.assertTrue(saved['api_key_present'])
        with self.db() as c:
            c.execute(
                "UPDATE embedding_settings SET api_key_ciphertext=%s WHERE workspace_id=%s",
                ('enc:v1:not-a-valid-fernet-token', DEFAULT),
            )
        tampered = dict(self.row())
        before_access = self.access_version()
        with patch.object(socket, 'socket', side_effect=AssertionError('network used')), \
                patch.object(socket, 'getaddrinfo', side_effect=AssertionError('dns used')):
            with self.assertRaises(HTTPException) as caught:
                self.put({**self.external_body(), 'api_key': None})
        self.assertEqual(caught.exception.status_code, 503)
        self.assertEqual(caught.exception.detail, 'llm_credential_unreadable')
        self.assertNotIn('fernet', str(caught.exception))
        self.assertEqual(dict(self.row()), tampered)
        self.assertEqual(self.access_version(), before_access)


if __name__ == '__main__':
    unittest.main()
