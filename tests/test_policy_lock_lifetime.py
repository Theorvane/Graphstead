"""Focused regressions for POLICY_LOCK lifetime, bounded S3 I/O, denial send timeout,
and conservative idle_in_transaction_session_timeout configuration.
"""
import asyncio
import contextlib
import io
import json
import os
import secrets
import threading
import time
import unittest
import uuid
import zipfile
from unittest.mock import MagicMock, patch

from botocore.config import Config
from fastapi import HTTPException, UploadFile
import psycopg

from app import access, collaboration_store, store, workspace_api
from app.access import AccessScope, PolicyBoundary
from app.domain.access import Principal
from app.infra import storage
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK
try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


class _FakeResult:
    def __init__(self, row=None, rows=None):
        self._row = row
        self._rows = rows if rows is not None else ([] if row is None else [row])

    def fetchone(self):
        return self._row

    def fetchall(self):
        return list(self._rows)

    def __iter__(self):
        return iter(self._rows)


class _UnitDB:
    """In-memory fake DB tracking open transactions and POLICY_LOCK holds."""

    def __init__(self):
        self.open_connections = 0
        self.lock_held = False
        self.lock_acquisitions = 0
        self.notes = {}
        self.versions = []
        self.version_metadata = []
        self.jobs = {}
        self.grants = []
        self.org_enabled = False
        self.access_version = 1
        self.commit_error = None
        self.commit_exit_error = None
        self.fail_auth_on_commit = False
        self.fail_on_insert_count = 0

    def connect(self):
        return _UnitConnection(self)


class _UnitConnection:
    def __init__(self, db_state):
        self._db = db_state
        self._entered = False
        self._holds_lock = False
        self._is_write = False
        self._snapshot = None

    def __enter__(self):
        self._entered = True
        self._db.open_connections += 1
        self._snapshot = (
            {k: dict(v) for k, v in self._db.notes.items()},
            list(self._db.versions),
            list(self._db.version_metadata),
            dict(self._db.jobs),
            list(self._db.grants),
            self._db.access_version,
        )
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is not None and self._snapshot is not None:
            (
                self._db.notes,
                self._db.versions,
                self._db.version_metadata,
                self._db.jobs,
                self._db.grants,
                self._db.access_version,
            ) = self._snapshot
        ambiguous_error = None
        if exc_type is None and self._is_write and self._db.commit_exit_error is not None:
            # Simulate server-side COMMIT succeeding before connection drops and driver raises.
            ambiguous_error = self._db.commit_exit_error
        if self._holds_lock:
            self._db.lock_held = False
            self._holds_lock = False
        if self._entered:
            self._db.open_connections -= 1
            self._entered = False
        if ambiguous_error is not None:
            raise ambiguous_error
        return False

    @contextlib.contextmanager
    def transaction(self):
        snap = (
            {k: dict(v) for k, v in self._db.notes.items()},
            list(self._db.versions),
            list(self._db.version_metadata),
            dict(self._db.jobs),
            list(self._db.grants),
        )
        try:
            yield self
        except BaseException:
            (
                self._db.notes,
                self._db.versions,
                self._db.version_metadata,
                self._db.jobs,
                self._db.grants,
            ) = snap
            raise

    def execute(self, sql, args=None):
        normalized = ' '.join(sql.split())
        if 'pg_advisory_xact_lock(%s)' in normalized:
            if args and args[0] == POLICY_LOCK:
                self._holds_lock = True
                self._db.lock_held = True
                self._db.lock_acquisitions += 1
                self._is_write = True
            return _FakeResult()
        if 'FROM app_users WHERE id=%s AND NOT disabled' in normalized:
            if self._is_write and self._db.fail_auth_on_commit:
                return _FakeResult(None)
            return _FakeResult({'?column?': 1})
        if 'FROM sessions WHERE token=%s' in normalized:
            if self._is_write and self._db.fail_auth_on_commit:
                return _FakeResult(None)
            return _FakeResult({'?column?': 1})
        if 'FROM workspace_members' in normalized and "role IN ('owner','editor')" in normalized:
            if self._is_write and self._db.fail_auth_on_commit:
                return _FakeResult(None)
            return _FakeResult({'?column?': 1})
        if 'FROM workspace_members m WHERE m.workspace_id=%s' in normalized:
            if self._is_write and self._db.fail_auth_on_commit:
                return _FakeResult(None)
            return _FakeResult({'role': 'owner'})
        if 'FROM group_members' in normalized or 'FROM note_grants' in normalized or 'FROM note_shares' in normalized:
            return _FakeResult(rows=[])
        if 'SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s' in normalized:
            rows = [
                {
                    'id': nid,
                    'parent_id': n['parent_id'],
                    'restricted': n['restricted'],
                    'deleted': n['deleted'],
                }
                for nid, n in self._db.notes.items()
                if n['workspace_id'] == args[0]
            ]
            return _FakeResult(rows=rows)
        if 'FROM collaboration_documents WHERE note_id=%s' in normalized:
            return _FakeResult(None)
        if 'FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted' in normalized:
            n = self._db.notes.get(str(args[0]))
            if n and n['workspace_id'] == str(args[1]) and not n['deleted']:
                return _FakeResult(dict(n))
            return _FakeResult(None)
        if 'FROM notes WHERE id=%s' in normalized:
            n = self._db.notes.get(str(args[0]))
            return _FakeResult(dict(n) if n else None)
        if normalized.startswith('INSERT INTO notes'):
            if self._db.commit_error is not None:
                raise self._db.commit_error
            if self._db.fail_on_insert_count > 0:
                self._db.fail_on_insert_count -= 1
                raise psycopg.errors.UniqueViolation('duplicate title')
            if len(args) == 6:
                nid, title, body, wid, parent_id, source_id = args
            else:
                nid, title, body = args
                wid, parent_id, source_id = DEFAULT, None, 'local-wiki'
            self._db.notes[str(nid)] = {
                'id': str(nid),
                'title': title,
                'body': body,
                'rev': 1,
                'deleted': False,
                'workspace_id': str(wid),
                'parent_id': parent_id,
                'source_id': source_id,
                'icon': '',
                'cover': '',
                'restricted': False,
            }
            self._db.access_version += 1
            return _FakeResult()
        if normalized.startswith('UPDATE notes SET title=%s'):
            if self._db.commit_error is not None:
                raise self._db.commit_error
            title, body, rev, deleted, nid = args
            row = self._db.notes[str(nid)]
            row.update({'title': title, 'body': body, 'rev': rev, 'deleted': deleted})
            self._db.access_version += 1
            return _FakeResult()
        if normalized.startswith('UPDATE notes SET icon=%s'):
            icon, cover, restricted, nid = args
            self._db.notes[str(nid)].update({'icon': icon, 'cover': cover, 'restricted': restricted})
            return _FakeResult()
        if normalized.startswith('INSERT INTO note_grants'):
            self._db.grants.append(args)
            return _FakeResult()
        if normalized.startswith('INSERT INTO versions'):
            self._db.versions.append(args)
            return _FakeResult()
        if normalized.startswith('INSERT INTO version_metadata'):
            self._db.version_metadata.append(args)
            return _FakeResult()
        if normalized.startswith('INSERT INTO jobs'):
            self._db.jobs[str(args[0])] = args[1]
            return _FakeResult()
        if 'FROM organization_settings WHERE id=1' in normalized:
            return _FakeResult({'enabled': self._db.org_enabled})
        if 'SELECT version FROM access_version WHERE id=1' in normalized:
            return _FakeResult({'version': self._db.access_version})
        raise AssertionError(f'Unexpected SQL in unit fixture: {normalized}')


class PolicyLockLifetimeUnitTests(unittest.TestCase):
    def setUp(self):
        self.unit_db = _UnitDB()
        self.scope = AccessScope(Principal(OWNER, DEFAULT), state={'auth_session': 'synthetic-session-token-secret'})
        self.s3_configs = []
        self.put_events = []
        self.deleted_keys = []
        self.objects = {}
        self.on_put = None
        self.delete_error = None

        outer = self

        class FakeS3:
            def put_object(self, **kwargs):
                outer.put_events.append({
                    'key': kwargs['Key'],
                    'open_connections': outer.unit_db.open_connections,
                    'lock_held': outer.unit_db.lock_held,
                })
                if outer.on_put is not None:
                    outer.on_put(kwargs)
                outer.objects[kwargs['Key']] = kwargs['Body']

            def delete_object(self, **kwargs):
                outer.deleted_keys.append(kwargs['Key'])
                if outer.delete_error is not None:
                    raise outer.delete_error
                outer.objects.pop(kwargs['Key'], None)

        def fake_s3(config=None):
            outer.s3_configs.append(config)
            return FakeS3()

        self.fake_s3 = fake_s3
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main as main_mod
        self.main = main_mod

    def test_ordinary_save_uses_explicit_bounded_botocore_config(self):
        with patch.object(store, 'db', self.unit_db.connect), patch.object(store, 's3', side_effect=self.fake_s3):
            nid = store.save('Bounded Config', 'Synthetic body', scope=self.scope)
        self.assertTrue(nid)
        self.assertEqual(len(self.s3_configs), 1)
        cfg = self.s3_configs[0]
        self.assertIsInstance(cfg, Config)
        self.assertEqual(cfg.connect_timeout, store.S3_CONNECT_TIMEOUT)
        self.assertEqual(cfg.read_timeout, store.S3_READ_TIMEOUT)
        self.assertLess(cfg.connect_timeout, 60)
        self.assertLess(cfg.read_timeout, 60)
        self.assertEqual(cfg.retries, {'max_attempts': store.S3_MAX_ATTEMPTS, 'mode': 'standard'})

    def test_collaboration_writer_preserves_tight_bounded_s3_config(self):
        with patch.object(store, 's3', side_effect=self.fake_s3):
            store.s3_client(store._COLLABORATION_WRITER)
        cfg = self.s3_configs[-1]
        self.assertIsInstance(cfg, Config)
        self.assertEqual(cfg.connect_timeout, 2)
        self.assertEqual(cfg.read_timeout, 2)
        self.assertEqual(cfg.retries, {'total_max_attempts': 1})

    def test_save_runs_s3_put_outside_db_transaction_and_policy_lock(self):
        with patch.object(store, 'db', self.unit_db.connect), patch.object(store, 's3', side_effect=self.fake_s3):
            nid = store.save('Initial', 'Body v1', scope=self.scope)
            store.save('Initial', 'Body v2', note_id=nid, expected=1, scope=self.scope)
        self.assertEqual(len(self.put_events), 2)
        for event in self.put_events:
            self.assertEqual(event['open_connections'], 0)
            self.assertFalse(event['lock_held'])
        self.assertEqual(self.unit_db.lock_acquisitions, 2)
        self.assertEqual(self.unit_db.notes[nid]['rev'], 2)
        self.assertEqual(len({e['key'] for e in self.put_events}), 2)

    def test_save_post_upload_conflict_deletes_orphan_and_preserves_error(self):
        with patch.object(store, 'db', self.unit_db.connect), patch.object(store, 's3', side_effect=self.fake_s3):
            nid = store.save('Conflict Note', 'v1 body', scope=self.scope)
            original_key = self.unit_db.versions[0][3]

            def concurrent_bump(_kwargs):
                self.unit_db.notes[nid]['rev'] = 2
                self.unit_db.notes[nid]['body'] = 'winner v2'

            self.on_put = concurrent_bump
            with self.assertRaisesRegex(RuntimeError, 'Revision conflict; reload before saving'):
                store.save('Conflict Note', 'stale v2', note_id=nid, expected=1, scope=self.scope)

        orphan_key = self.put_events[-1]['key']
        self.assertNotEqual(orphan_key, original_key)
        self.assertEqual(self.deleted_keys, [orphan_key])
        self.assertIn(original_key, self.objects)
        self.assertNotIn(orphan_key, self.objects)
        self.assertEqual(self.unit_db.notes[nid]['body'], 'winner v2')
        self.assertEqual(len(self.unit_db.versions), 1)

    def test_save_post_upload_auth_revocation_deletes_orphan_without_commit(self):
        with patch.object(store, 'db', self.unit_db.connect), patch.object(store, 's3', side_effect=self.fake_s3):
            def revoke_during_upload(_kwargs):
                self.unit_db.fail_auth_on_commit = True

            self.on_put = revoke_during_upload
            with self.assertRaises(HTTPException) as denied:
                store.save('Revoked Note', 'unauthorized body', scope=self.scope)

        self.assertEqual(denied.exception.status_code, 401)
        self.assertEqual(len(self.deleted_keys), 1)
        self.assertEqual(self.objects, {})
        self.assertEqual(self.unit_db.notes, {})
        self.assertEqual(self.unit_db.versions, [])

    def test_save_db_exception_and_cleanup_error_never_masks_original_error(self):
        with patch.object(store, 'db', self.unit_db.connect), patch.object(store, 's3', side_effect=self.fake_s3):
            self.unit_db.commit_error = psycopg.OperationalError('synthetic db failure')
            self.delete_error = RuntimeError('synthetic s3 delete failure')
            with self.assertLogs('graphstead.store', level='WARNING') as logs:
                with self.assertRaisesRegex(psycopg.OperationalError, 'synthetic db failure'):
                    store.save('Failing Commit', 'secret-body-never-logged', scope=self.scope)
        self.assertEqual(len(self.deleted_keys), 1)
        self.assertTrue(any('storage_cleanup_failed operation=s3_orphan_cleanup' in msg for msg in logs.output))
        self.assertFalse(any('secret-body-never-logged' in msg for msg in logs.output))

    def test_duplicate_route_uploads_outside_policy_lock_and_retries_title_sql_only(self):
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(workspace_api, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            src_id = store.save('Original Page', 'Body to duplicate', scope=self.scope)
            self.put_events.clear()
            self.unit_db.fail_on_insert_count = 2
            result = self.main.duplicate_note(src_id, {}, {'scope': self.scope})

        self.assertEqual(len(self.put_events), 1)
        self.assertEqual(self.put_events[0]['open_connections'], 0)
        self.assertFalse(self.put_events[0]['lock_held'])
        self.assertEqual(self.unit_db.notes[result['id']]['title'], 'Original Page (Copy) 3')

    def test_duplicate_route_cleans_orphan_when_auth_revoked_after_upload(self):
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(workspace_api, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            src_id = store.save('Source Page', 'Body to duplicate', scope=self.scope)
            self.put_events.clear()
            self.on_put = lambda _kw: setattr(self.unit_db, 'fail_auth_on_commit', True)
            with self.assertRaises(HTTPException) as denied:
                self.main.duplicate_note(src_id, {}, {'scope': self.scope})

        self.assertEqual(denied.exception.status_code, 401)
        self.assertEqual(len(self.deleted_keys), 1)
        self.assertEqual(len(self.unit_db.notes), 1)

    def test_import_route_uploads_all_files_outside_policy_lock_and_cleans_orphans_on_failure(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('Alpha.md', 'First body')
            zf.writestr('Beta.md', 'Second body')
            zf.writestr('Gamma.md', 'Third body')
        archive = buf.getvalue()

        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            upload = UploadFile(filename='bundle.zip', file=io.BytesIO(archive))
            created = asyncio.run(self.main.import_notes(file=upload, row={'scope': self.scope}))

        self.assertEqual(len(created['created']), 3)
        self.assertEqual(len(self.put_events), 3)
        for event in self.put_events:
            self.assertEqual(event['open_connections'], 0)
            self.assertFalse(event['lock_held'])
        self.assertEqual(self.unit_db.lock_acquisitions, 1)

        # Now fail auth right after the 3rd upload and ensure ALL 3 orphans are deleted.
        self.put_events.clear()
        self.deleted_keys.clear()
        self.objects.clear()
        self.unit_db.notes.clear()
        self.unit_db.versions.clear()

        def revoke_on_third(_kw):
            if len(self.put_events) == 3:
                self.unit_db.fail_auth_on_commit = True

        self.on_put = revoke_on_third
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            upload = UploadFile(filename='bundle.zip', file=io.BytesIO(archive))
            with self.assertRaises(HTTPException) as denied:
                asyncio.run(self.main.import_notes(file=upload, row={'scope': self.scope}))

        self.assertEqual(denied.exception.status_code, 401)
        self.assertEqual(len(self.deleted_keys), 3)
        self.assertEqual(self.objects, {})
        self.assertEqual(self.unit_db.notes, {})

    def test_import_route_cleans_prior_and_failing_orphans_on_mid_batch_s3_timeout(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('One.md', 'Body 1')
            zf.writestr('Two.md', 'Body 2')
        archive = buf.getvalue()

        def store_then_timeout_second(kwargs):
            if len(self.put_events) == 2:
                # Simulate S3 accepting the second PUT before a read timeout drops the response.
                self.objects[kwargs['Key']] = kwargs['Body']
                raise TimeoutError('s3 read timeout after server accept')

        self.on_put = store_then_timeout_second
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            upload = UploadFile(filename='bundle.zip', file=io.BytesIO(archive))
            with self.assertRaisesRegex(TimeoutError, 's3 read timeout after server accept'):
                asyncio.run(self.main.import_notes(file=upload, row={'scope': self.scope}))

        self.assertEqual(len(self.put_events), 2)
        self.assertEqual(self.deleted_keys, [e['key'] for e in self.put_events])
        self.assertEqual(self.objects, {})
        self.assertEqual(self.unit_db.notes, {})

    def test_save_put_object_accepted_then_timeout_cleans_key_and_preserves_error(self):
        def store_then_timeout(kwargs):
            self.objects[kwargs['Key']] = kwargs['Body']
            raise TimeoutError('s3 response lost after write')

        self.on_put = store_then_timeout
        self.delete_error = RuntimeError('delete NoSuchKey or network blip')
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            with self.assertRaisesRegex(TimeoutError, 's3 response lost after write'):
                store.save('Timeout Write', 'Body bytes', scope=self.scope)

        self.assertEqual(len(self.put_events), 1)
        self.assertEqual(self.deleted_keys, [self.put_events[0]['key']])
        self.assertEqual(self.unit_db.notes, {})
        self.assertEqual(self.unit_db.versions, [])

    def test_ambiguous_commit_failure_preserves_committed_s3_objects_for_save_duplicate_and_import(self):
        # 1. Ordinary save(): server commits versions row, then connection drops at COMMIT exit.
        self.unit_db.commit_exit_error = psycopg.OperationalError('connection lost during COMMIT')
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            with self.assertLogs('graphstead.store', level='WARNING') as logs:
                with self.assertRaisesRegex(psycopg.OperationalError, 'connection lost during COMMIT'):
                    store.save('Ambiguous Save', 'SECRET_BODY_AMBIGUOUS', scope=self.scope)

        self.assertEqual(self.deleted_keys, [])
        self.assertEqual(len(self.unit_db.versions), 1)
        committed_key = self.unit_db.versions[0][3]
        self.assertIn(committed_key, self.objects)
        joined = '\n'.join(logs.output)
        self.assertIn('storage_cleanup_skipped operation=policy_lock_save reason=ambiguous_commit', joined)
        self.assertNotIn('SECRET_BODY_AMBIGUOUS', joined)
        self.assertNotIn(committed_key, joined)

        # 2. duplicate_note(): server commits duplicate versions row, then drops at COMMIT exit.
        src_id = self.unit_db.versions[0][0]
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(workspace_api, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            with self.assertLogs('graphstead.store', level='WARNING') as dup_logs:
                with self.assertRaisesRegex(psycopg.OperationalError, 'connection lost during COMMIT'):
                    self.main.duplicate_note(src_id, {}, {'scope': self.scope})

        self.assertEqual(self.deleted_keys, [])
        self.assertEqual(len(self.unit_db.versions), 2)
        dup_key = self.unit_db.versions[1][3]
        self.assertIn(dup_key, self.objects)
        self.assertIn('storage_cleanup_skipped operation=policy_lock_duplicate reason=ambiguous_commit', '\n'.join(dup_logs.output))

        # 3. import_notes(): server commits imported versions rows, then drops at COMMIT exit.
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('ImpA.md', 'Body A')
            zf.writestr('ImpB.md', 'Body B')
        with patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            upload = UploadFile(filename='ambiguous.zip', file=io.BytesIO(buf.getvalue()))
            with self.assertLogs('graphstead.store', level='WARNING') as imp_logs:
                with self.assertRaisesRegex(psycopg.OperationalError, 'connection lost during COMMIT'):
                    asyncio.run(self.main.import_notes(file=upload, row={'scope': self.scope}))

        self.assertEqual(self.deleted_keys, [])
        self.assertEqual(len(self.unit_db.versions), 4)
        for row in self.unit_db.versions:
            self.assertIn(row[3], self.objects)
        self.assertIn('storage_cleanup_skipped operation=policy_lock_import reason=ambiguous_commit', '\n'.join(imp_logs.output))

    def test_policy_boundary_denial_send_times_out_and_closes_connection(self):
        self.assertEqual(access.SEND_TIMEOUT_SECONDS, 30)
        connections = []

        class GateConn:
            def __init__(self, version_value):
                self.version_value = version_value
                self.closed = False

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.closed = True
                return False

            def execute(self, sql, args=None):
                if 'SELECT version FROM access_version' in sql:
                    return _FakeResult({'version': self.version_value})
                return _FakeResult({'?column?': 1})

            def close(self):
                self.closed = True

        # First db() call snapshots version=1; second db() call in gate() sees version=2 -> 409 denial.
        versions = iter([1, 2])

        def fake_db():
            conn = GateConn(next(versions))
            connections.append(conn)
            return conn

        async def app_ok(scope, receive, send):
            await send({'type': 'http.response.start', 'status': 200, 'headers': []})
            await send({'type': 'http.response.body', 'body': b'{"ok":true}'})

        async def receive():
            return {'type': 'http.request', 'body': b'', 'more_body': False}

        async def stalled_send(_message):
            await asyncio.Future()

        boundary = PolicyBoundary(app_ok)
        started = time.monotonic()
        with patch.object(access, 'db', side_effect=fake_db), patch.object(access, 'SEND_TIMEOUT_SECONDS', 0.05):
            with self.assertRaises(TimeoutError):
                asyncio.run(boundary({'type': 'http', 'path': '/api/notes', 'state': {}}, receive, stalled_send))
        elapsed = time.monotonic() - started

        self.assertLess(elapsed, 1.0)
        self.assertEqual(len(connections), 2)
        self.assertTrue(connections[1].closed)

    def test_idle_in_transaction_session_timeout_configuration_and_validation(self):
        with patch.dict(os.environ, {'DB_PASSWORD': 'synthetic-db-password'}, clear=False):
            os.environ.pop('GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS', None)
            self.assertEqual(storage.idle_in_tx_timeout_ms(), 60000)
            with patch.object(psycopg, 'connect', return_value=MagicMock()) as connect:
                storage.db()
            self.assertEqual(
                connect.call_args.kwargs['options'],
                '-c idle_in_transaction_session_timeout=60000',
            )

            # Preserves caller options (e.g. collaboration_store.db()) without colliding.
            with patch.object(psycopg, 'connect', return_value=MagicMock()) as connect:
                collaboration_store.db()
            self.assertEqual(
                connect.call_args.kwargs['options'],
                '-c statement_timeout=10000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=60000',
            )
            self.assertEqual(connect.call_args.kwargs['connect_timeout'], 3)

            # Respects explicit caller override in options.
            with patch.object(psycopg, 'connect', return_value=MagicMock()) as connect:
                storage.db(options='-c idle_in_transaction_session_timeout=15000')
            self.assertEqual(
                connect.call_args.kwargs['options'],
                '-c idle_in_transaction_session_timeout=15000',
            )

        with patch.dict(os.environ, {'DB_PASSWORD': 'synthetic-db-password', 'GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS': '45000'}):
            self.assertEqual(storage.idle_in_tx_timeout_ms(), 45000)
            with patch.object(psycopg, 'connect', return_value=MagicMock()) as connect:
                storage.db()
            self.assertEqual(
                connect.call_args.kwargs['options'],
                '-c idle_in_transaction_session_timeout=45000',
            )

        with patch.dict(os.environ, {'DB_PASSWORD': 'synthetic-db-password', 'GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS': '0'}):
            self.assertEqual(storage.idle_in_tx_timeout_ms(), 0)
            with patch.object(psycopg, 'connect', return_value=MagicMock()) as connect:
                storage.db()
            self.assertNotIn('options', connect.call_args.kwargs)

        for invalid in ('-1', 'abc', '60s', '10; DROP TABLE notes', '999999999999', '   ', '²'):
            with patch.dict(os.environ, {'GRAPHSTEAD_IDLE_IN_TX_TIMEOUT_MS': invalid}):
                with self.assertRaises(ValueError):
                    storage.idle_in_tx_timeout_ms()

    def test_timing_diagnostics_contain_zero_secrets_bodies_or_tokens(self):
        secret_body = 'TOP_SECRET_NOTE_BODY_9911'
        secret_title = 'SECRET_TITLE_8822'
        secret_token = 'synthetic-session-token-secret'
        secret_password = 'SUPER_SECRET_PASSWORD_7733'

        with patch.dict(os.environ, {'DB_PASSWORD': secret_password, 'S3_PASSWORD': secret_password}), \
                patch.object(store, 'SLOW_TIMING_MS', 0.0), \
                patch.object(store, 'db', self.unit_db.connect), \
                patch.object(self.main, 'db', self.unit_db.connect), \
                patch.object(workspace_api, 'db', self.unit_db.connect), \
                patch.object(store, 's3', side_effect=self.fake_s3):
            with self.assertLogs('graphstead.store', level='DEBUG') as logs:
                nid = store.save(secret_title, secret_body, scope=self.scope)
                self.main.duplicate_note(nid, {}, {'scope': self.scope})

        joined = '\n'.join(logs.output)
        self.assertIn('storage_timing operation=s3_put_object elapsed_ms=', joined)
        self.assertIn('storage_timing operation=policy_lock_save elapsed_ms=', joined)
        self.assertIn('storage_timing operation=policy_lock_duplicate elapsed_ms=', joined)
        for forbidden in (secret_body, secret_title, secret_token, secret_password, nid, 'notes/'):
            self.assertNotIn(forbidden, joined)


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'isolated PostgreSQL fixture requires explicit opt-in')
class PolicyLockLifetimePostgresTests(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main as main_mod
        self.main = main_mod
        for mod in (self.main, workspace_api):
            self.patches.enter_context(patch.object(mod, 'db', self.db))

    def _assert_policy_lock_free_during_stalled_upload(self, operation):
        in_upload = threading.Event()
        release_upload = threading.Event()
        put_keys = []
        base_objects = self.objects

        class StalledS3:
            def put_object(self, **kwargs):
                put_keys.append(kwargs['Key'])
                in_upload.set()
                if not release_upload.wait(10):
                    raise AssertionError('stalled upload did not release')
                base_objects[kwargs['Key']] = kwargs['Body']

            def delete_object(self, **kwargs):
                base_objects.pop(kwargs['Key'], None)

        result = []
        errors = []

        def run_op():
            try:
                result.append(operation())
            except BaseException as exc:
                errors.append(exc)

        with patch.object(store, 's3', return_value=StalledS3()):
            worker_thread = threading.Thread(target=run_op)
            worker_thread.start()
            try:
                self.assertTrue(in_upload.wait(5), 'operation never reached S3 put_object')
                # While S3 put_object is stalled, both ShareLock AND ExclusiveLock
                # on POLICY_LOCK must be immediately acquirable (no holder!).
                with self.db() as c:
                    c.execute("SET LOCAL lock_timeout='250ms'")
                    c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
                with self.db() as c:
                    c.execute("SET LOCAL lock_timeout='250ms'")
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                    holders = c.execute(
                        "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND objid=%s AND pid<>pg_backend_pid()",
                        (POLICY_LOCK,),
                    ).fetchone()['n']
                    self.assertEqual(holders, 0)
            finally:
                release_upload.set()
                worker_thread.join(5)

        self.assertFalse(worker_thread.is_alive())
        self.assertEqual(errors, [])
        self.assertTrue(put_keys)
        return result[0]

    def test_real_pg_save_does_not_hold_policy_lock_during_stalled_s3_upload(self):
        self._assert_policy_lock_free_during_stalled_upload(
            lambda: store.save('Synthetic', 'Updated body', self.nid, 1, scope=self.scope)
        )
        with self.db() as c:
            row = c.execute('SELECT rev, body FROM notes WHERE id=%s', (self.nid,)).fetchone()
            self.assertEqual(row['rev'], 2)
            self.assertEqual(row['body'], 'Updated body')

    def test_real_pg_duplicate_does_not_hold_policy_lock_during_stalled_s3_upload(self):
        created = self._assert_policy_lock_free_during_stalled_upload(
            lambda: self.main.duplicate_note(self.nid, {}, {'scope': self.scope})
        )
        with self.db() as c:
            self.assertIsNotNone(c.execute('SELECT id FROM notes WHERE id=%s', (created['id'],)).fetchone())

    def test_real_pg_import_does_not_hold_policy_lock_during_stalled_s3_upload(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('Imported One.md', 'Imported body one')
        payload = buf.getvalue()
        created = self._assert_policy_lock_free_during_stalled_upload(
            lambda: asyncio.run(
                self.main.import_notes(
                    file=UploadFile(filename='imp.zip', file=io.BytesIO(payload)),
                    row={'scope': self.scope},
                )
            )
        )
        self.assertEqual(len(created['created']), 1)

    def test_real_pg_post_upload_revocation_cleans_orphan_and_blocks_commit(self):
        uid = str(uuid.uuid4())
        token = secrets.token_hex(32)
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (uid, 'editor-' + uid))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (DEFAULT, uid))
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,clock_timestamp()+interval '1 hour',%s)",
                (token, 'csrf', uid),
            )
        editor_scope = AccessScope(Principal(uid, DEFAULT), state={'auth_session': token})
        deleted_keys = []
        uploaded_keys = []

        class RevokingS3:
            def put_object(self, **kwargs):
                uploaded_keys.append(kwargs['Key'])
                self_objects = kwargs['Body']
                self.stored = self_objects
                with self_outer.db() as c:
                    c.execute('DELETE FROM sessions WHERE token=%s', (token,))

            def delete_object(self, **kwargs):
                deleted_keys.append(kwargs['Key'])

        self_outer = self
        with patch.object(store, 's3', return_value=RevokingS3()):
            with self.assertRaises(HTTPException) as denied:
                store.save('Synthetic', 'Unauthorized edit', self.nid, 1, scope=editor_scope)
        self.assertEqual(denied.exception.status_code, 401)
        self.assertEqual(len(uploaded_keys), 1)
        self.assertEqual(deleted_keys, uploaded_keys)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s', (self.nid,)).fetchone()['rev'], 1)

    def test_real_pg_ambiguous_commit_preserves_live_version_and_object(self):
        real_db = self.db
        call_count = 0
        deleted_keys = []
        uploaded_keys = []
        base_objects = self.objects

        class TrackingS3:
            def put_object(self, **kwargs):
                uploaded_keys.append(kwargs['Key'])
                base_objects[kwargs['Key']] = kwargs['Body']

            def delete_object(self, **kwargs):
                deleted_keys.append(kwargs['Key'])
                base_objects.pop(kwargs['Key'], None)

        class DropAfterCommit:
            def __init__(self, inner):
                self._inner = inner

            def __enter__(self):
                self._inner.__enter__()
                return self._inner

            def __exit__(self, exc_type, exc, tb):
                result = self._inner.__exit__(exc_type, exc, tb)
                if exc_type is None:
                    raise psycopg.OperationalError('connection dropped after server COMMIT')
                return result

        def flaky_commit_db():
            nonlocal call_count
            call_count += 1
            conn = real_db()
            # Call 1 is Phase 1 preflight read; Call 2 is Phase 3 SQL commit.
            return DropAfterCommit(conn) if call_count == 2 else conn

        with patch.object(store, 'db', flaky_commit_db), patch.object(store, 's3', return_value=TrackingS3()):
            with self.assertRaisesRegex(psycopg.OperationalError, 'connection dropped after server COMMIT'):
                store.save('Synthetic', 'Committed despite drop', self.nid, 1, scope=self.scope)

        self.assertEqual(len(uploaded_keys), 1)
        self.assertEqual(deleted_keys, [])
        self.assertIn(uploaded_keys[0], self.objects)
        with self.db() as c:
            row = c.execute('SELECT rev, object_key FROM versions WHERE note_id=%s AND rev=2', (self.nid,)).fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(row['object_key'], uploaded_keys[0])

    def test_real_pg_open_page_upload_does_not_hold_policy_lock(self):
        from app import collection_writes
        did, rid = str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO collections(id,workspace_id,name,fallback_view_kind) VALUES(%s,%s,'Open Page DB','table')",
                (did, DEFAULT),
            )
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Row Page','{}'::jsonb,0)""",
                (rid, did, DEFAULT),
            )
        routes = {r.name: r.endpoint for r in self.main.app.routes if hasattr(r, 'endpoint')}
        with patch.object(collection_writes, 'db', self.db):
            result = self._assert_policy_lock_free_during_stalled_upload(
                lambda: routes['open_document'](
                    did, rid, {'expected_item_rev': 1, 'expected_collection_rev': 1}, {'scope': self.scope}
                )
            )
        self.assertIn('note_id', result)
        with self.db() as c:
            row = c.execute('SELECT note_id, rev FROM collection_items WHERE id=%s', (rid,)).fetchone()
            self.assertEqual(str(row['note_id']), result['note_id'])
            self.assertEqual(int(row['rev']), 2)
            db_row = c.execute('SELECT content_rev FROM collections WHERE id=%s', (did,)).fetchone()
            self.assertEqual(int(db_row['content_rev']), 2)
            note = c.execute('SELECT id FROM notes WHERE id=%s AND NOT deleted', (result['note_id'],)).fetchone()
            self.assertIsNotNone(note)
            job = c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (result['note_id'],)).fetchone()
            self.assertEqual(int(job['wanted']), 1)

    def test_real_pg_update_row_linked_rename_does_not_hold_policy_lock_during_upload(self):
        from app import collection_writes
        did, rid, nid = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body,icon,cover) VALUES(%s,%s,'Row title','body bytes','','')",
                (nid, DEFAULT),
            )
            c.execute(
                "INSERT INTO collections(id,workspace_id,name,fallback_view_kind) VALUES(%s,%s,'Rename DB','table')",
                (did, DEFAULT),
            )
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Row title','{}'::jsonb,0)""",
                (rid, did, DEFAULT, nid),
            )
        routes = {r.name: r.endpoint for r in self.main.app.routes if hasattr(r, 'endpoint')}
        with patch.object(collection_writes, 'db', self.db):
            result = self._assert_policy_lock_free_during_stalled_upload(
                lambda: routes['update_item'](
                    did, rid,
                    {'title': 'Renamed Row', 'expected_item_rev': 1, 'expected_collection_rev': 1,
                     'expected_content_rev': 1, 'expected_note_rev': 1},
                    {'scope': self.scope},
                )
            )
        self.assertEqual(result['item']['title'], 'Renamed Row')
        with self.db() as c:
            note = c.execute('SELECT title, body, rev FROM notes WHERE id=%s', (nid,)).fetchone()
            self.assertEqual((note['title'], note['body'], int(note['rev'])), ('Renamed Row', 'body bytes', 2))
            row = c.execute('SELECT title, rev FROM collection_items WHERE id=%s', (rid,)).fetchone()
            self.assertEqual((row['title'], int(row['rev'])), ('Renamed Row', 2))
            self.assertEqual(c.execute('SELECT count(*) AS n FROM versions WHERE note_id=%s', (nid,)).fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (nid,)).fetchone()['wanted'], 2)

    def test_real_pg_idle_in_transaction_session_timeout_applied(self):
        timeout_ms = storage.idle_in_tx_timeout_ms()
        self.assertEqual(timeout_ms, 60000)
        with psycopg.connect(
            host=str(self.socket),
            port=15439,
            dbname='postgres',
            options=f'-c idle_in_transaction_session_timeout={timeout_ms}',
        ) as c:
            setting = c.execute('SHOW idle_in_transaction_session_timeout').fetchone()[0]
        self.assertEqual(setting, '1min')


if __name__ == '__main__':
    unittest.main()


@unittest.skipUnless(
    os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1' and os.getenv('GRAPHSTEAD_TEST_REDIS') == '1',
    'requires disposable PostgreSQL and authenticated Redis',
)
class ProposalPolicyLockPostgresTests(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.objects.clear()
        import json
        from uuid import uuid4
        from cryptography.fernet import Fernet
        from fastapi import Request
        from fastapi.testclient import TestClient
        from app import agent_actions, agent_api, agent_tools, chat_api, collection_writes, collections_api, properties_api
        self.json = json
        self.uuid4 = uuid4
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main as main_mod
        self.main_mod = main_mod
        self.patches.enter_context(patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()))
        self.patches.enter_context(patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()))
        for module in (agent_actions, agent_api, agent_tools, chat_api, collection_writes, collections_api, properties_api, main_mod, workspace_api):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        self.patches.enter_context(patch.object(agent_api, '_discover_catalog', return_value=[
            {'id': 'one', 'label': 'one', 'default_effort': None, 'efforts': []}
        ]))
        uid = str(OWNER)
        with self.db() as c:
            pid = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'custom','Custom 1','https://example.invalid') RETURNING provider_id",
                (uid,),
            ).fetchone()['provider_id']
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,provider_id) "
                "VALUES(%s,'https://example.invalid','one',%s)",
                (uid, pid),
            )
            note_id = str(uuid4())
            c.execute("INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,'Synthetic Lock Target','body',1)",
                      (note_id, DEFAULT))
        self.target_id = note_id
        def current(request: Request):
            return {'csrf': 'ok', 'scope': AccessScope(Principal(uid, DEFAULT), state=request.scope.get('state', {}))}
        self.patches.enter_context(patch.dict(main_mod.app.dependency_overrides, {main_mod.current: current}))
        self.client = TestClient(main_mod.app, base_url=main_mod.ORIGIN, headers={
            'origin': main_mod.ORIGIN, 'x-csrf': 'ok',
        })
        self.addCleanup(self.client.close)
        self.uid = uid
        self.base = '/api/agent/sessions'
        self.ids = []
        self.addCleanup(self._clean)

    def _clean(self):
        from app import chat_store
        for sid in self.ids:
            try:
                chat_store.delete_session(self.uid, DEFAULT, sid)
            except Exception:
                pass

    def _propose(self, name, args):
        from app import agent_api
        res = self.client.post(self.base, json={})
        self.assertEqual(res.status_code, 201, res.text)
        sid = res.json()['id']
        self.ids.append(sid)
        call = dict(tool_calls=[dict(call_id='abc', name=name, arguments=self.json.dumps(args))],
                    assistant_message={'role': 'assistant'})
        with patch.object(agent_api, '_completion_turn', side_effect=[call]):
            run = self.client.post('/api/agent/run', json=dict(
                session_id=sid, expected_session_rev=1, prompt='change', lang='en'))
        self.assertEqual(run.status_code, 200, run.text)
        ref = run.json()['proposal']
        detail = self.client.get(f'{self.base}/{sid}/proposals/{ref["proposal_id"]}')
        self.assertEqual(detail.status_code, 200, detail.text)
        return sid, ref, detail.json()['review_token']

    def _assert_lock_free(self):
        with self.db() as c:
            c.execute("SET LOCAL lock_timeout='250ms'")
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            holders = c.execute(
                "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND objid=%s AND pid<>pg_backend_pid()",
                (POLICY_LOCK,),
            ).fetchone()['n']
            self.assertEqual(holders, 0)

    def test_proposal_upload_does_not_hold_policy_lock(self):
        sid, ref, token = self._propose('update_page', dict(
            note_id=self.target_id, expected_rev=1, mode='replace',
            title=None, body='lock free body', find=None,
        ))
        started = threading.Event()
        release = threading.Event()
        objects = self.objects
        class StalledS3:
            def put_object(inner, **kw):
                started.set()
                if not release.wait(10):
                    raise AssertionError('upload release timeout')
                objects[kw['Key']] = kw['Body']
            def delete_object(inner, **kw):
                objects.pop(kw['Key'], None)
        result = []
        errors = []
        def approve():
            try:
                result.append(self.client.post(f'{self.base}/{sid}/proposals/{ref["proposal_id"]}', json={
                    'decision': 'approve', 'turn_id': ref['turn_id'], 'review_token': token,
                }))
            except BaseException as exc:
                errors.append(exc)
        with patch.object(store, 's3', return_value=StalledS3()):
            thread = threading.Thread(target=approve)
            thread.start()
            try:
                self.assertTrue(started.wait(5), 'approval never reached S3 PUT')
                self._assert_lock_free()
            finally:
                release.set()
                thread.join(10)
        self.assertFalse(errors, errors)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0].status_code, 200, result[0].text)
        with self.db() as c:
            row = c.execute('SELECT rev,body FROM notes WHERE id=%s', (self.target_id,)).fetchone()
            self.assertEqual(int(row['rev']), 2)
            self.assertEqual(row['body'], 'lock free body')

    @unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1' and os.getenv('GRAPHSTEAD_TEST_REDIS') == '1', 'requires PostgreSQL and Redis')
    def test_template_apply_proposal_upload_does_not_hold_policy_lock(self):
        tid = str(self.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO note_templates(workspace_id,id,name,title_pattern,body,
                                              icon,cover,properties,created_by)
                   VALUES(%s,%s,'Lock Template','{{title}}','lock body','','','{}'::jsonb,%s)""",
                (DEFAULT, tid, OWNER),
            )
        sid, ref, token = self._propose('create_page_from_template', dict(
            template_id=tid, expected_rev=1, parent_id=None,
            title='Lock Page', timezone='UTC',
        ))
        started = threading.Event()
        release = threading.Event()
        objects = self.objects

        class StalledS3:
            def put_object(inner, **kw):
                started.set()
                if not release.wait(10):
                    raise AssertionError('upload release timeout')
                objects[kw['Key']] = kw['Body']

            def delete_object(inner, **kw):
                objects.pop(kw['Key'], None)

        result = []
        errors = []

        def approve():
            try:
                result.append(self.client.post(f'{self.base}/{sid}/proposals/{ref["proposal_id"]}', json={
                    'decision': 'approve', 'turn_id': ref['turn_id'], 'review_token': token,
                }))
            except BaseException as exc:
                errors.append(exc)

        with patch.object(store, 's3', return_value=StalledS3()):
            thread = threading.Thread(target=approve)
            thread.start()
            try:
                self.assertTrue(started.wait(5), 'approval never reached S3 PUT')
                self._assert_lock_free()
            finally:
                release.set()
                thread.join(10)
        self.assertFalse(errors, errors)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0].status_code, 200, result[0].text)
        with self.db() as c:
            note = c.execute(
                "SELECT title,body FROM notes WHERE workspace_id=%s AND title='Lock Page'", (DEFAULT,)
            ).fetchone()
            self.assertIsNotNone(note)
            self.assertEqual(note['body'], 'lock body')
            req = c.execute(
                'SELECT result_id FROM note_template_requests WHERE request_id=%s',
                (ref['proposal_id'],),
            ).fetchone()
            self.assertIsNotNone(req)

    def test_proposal_conflict_cleanup_does_not_hold_policy_lock(self):
        sid, ref, token = self._propose('update_page', dict(
            note_id=self.target_id, expected_rev=1, mode='replace',
            title=None, body='conflicting body', find=None,
        ))
        cleanup_started = threading.Event()
        cleanup_release = threading.Event()
        objects = self.objects
        outer = self
        class ConflictS3:
            def put_object(inner, **kw):
                objects[kw['Key']] = kw['Body']
                with outer.db() as c:
                    c.execute('UPDATE notes SET rev=2 WHERE id=%s', (outer.target_id,))
            def delete_object(inner, **kw):
                cleanup_started.set()
                if not cleanup_release.wait(10):
                    raise AssertionError('cleanup release timeout')
                objects.pop(kw['Key'], None)
        result = []
        errors = []
        def approve():
            try:
                result.append(self.client.post(f'{self.base}/{sid}/proposals/{ref["proposal_id"]}', json={
                    'decision': 'approve', 'turn_id': ref['turn_id'], 'review_token': token,
                }))
            except BaseException as exc:
                errors.append(exc)
        with patch.object(store, 's3', return_value=ConflictS3()):
            thread = threading.Thread(target=approve)
            thread.start()
            try:
                self.assertTrue(cleanup_started.wait(5), 'approval never reached orphan cleanup')
                self._assert_lock_free()
            finally:
                cleanup_release.set()
                thread.join(10)
        self.assertFalse(errors, errors)
        self.assertEqual(result[0].status_code, 409, result[0].text)
        self.assertEqual(objects, {})
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT rev FROM notes WHERE id=%s', (self.target_id,)).fetchone()['rev']), 2)

    def _assert_stream_lock_free(self):
        with self.db() as c:
            c.execute("SET LOCAL lock_timeout='250ms'")
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            holders = c.execute(
                "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' "
                "AND objid=%s AND pid<>pg_backend_pid()",
                (POLICY_LOCK,),
            ).fetchone()['n']
            self.assertEqual(holders, 0)

    def _stream_stall(self, mode):
        from app import agent_api as agent, agent_stream
        scope = AccessScope(Principal(OWNER, DEFAULT), state={'policy_version': 1})
        queue = asyncio.Queue()

        async def receive():
            return await queue.get()

        async def scenario():
            held = asyncio.Event()
            release = asyncio.Event()
            sent = []

            async def turn(progress):
                await progress.astatus('preparing')
                if mode == 'provider':
                    held.set()
                    await release.wait()
                elif mode == 'send':
                    # Producer is blocked waiting for acknowledgement while outer send stalls.
                    held.set()
                    await release.wait()
                else:
                    held.set()
                    await release.wait()
                return {'mode': 'local_rag'}

            stream = agent_stream.AgentRunStream(
                turn_factory=turn,
                gate=lambda snapshot, final=False: agent._check_stream_frame(
                    scope, snapshot, final=final
                ),
            )

            async def send(message):
                if (
                    mode == 'send'
                    and message.get('type') == 'http.response.body'
                    and message.get('body')
                ):
                    held.set()
                    await release.wait()
                sent.append(message)

            task = asyncio.create_task(stream.serve(
                receive, send, {'type': 'http.response.start', 'status': 200, 'headers': []}
            ))
            if mode == 'queue':
                # Stall the writer's first delivery by blocking the outer send on start? Start is
                # sent before offers; instead wait until producer is queued behind idle work.
                await asyncio.wait_for(held.wait(), 2)
            else:
                await asyncio.wait_for(held.wait(), 2)
            return task, release, sent

        with patch.object(agent, 'db', self.db), \
                patch.object(agent_stream, 'IDLE_RECHECK_SECONDS', 5.0):
            async def run():
                task, release, sent = await scenario()
                await asyncio.to_thread(self._assert_stream_lock_free)
                # No open gate transaction or lock may remain during the stall.
                with self.db() as c:
                    busy = c.execute(
                        "SELECT count(*) AS n FROM pg_stat_activity "
                        "WHERE datname=current_database() AND state LIKE 'idle in transaction%' "
                        "AND pid<>pg_backend_pid()"
                    ).fetchone()['n']
                self.assertEqual(busy, 0)
                release.set()
                await asyncio.wait_for(task, 3)
                frames = []
                for message in sent:
                    if message.get('type') == 'http.response.body' and message.get('body'):
                        for line in message['body'].splitlines():
                            if line:
                                frames.append(json.loads(line))
                self.assertEqual(frames[-1]['type'], 'done')
            asyncio.run(run())

    def test_stream_provider_stall_holds_no_policy_lock(self):
        self._stream_stall('provider')

    def test_stream_queue_and_send_stall_hold_no_policy_lock(self):
        self._stream_stall('send')
