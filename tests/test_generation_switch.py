"""Generation switch lock hygiene, cutover guard and isolated SQL rollback tests."""
import copy
import logging
import threading
import unittest
from unittest.mock import patch

import psycopg
from fastapi import HTTPException

from app import generation_service as service
from app import index_generations as generations
from app import read_service, store, worker
from app.access import AccessScope
from app.domain.access import Principal
from app.domain.knowledge import identity
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


class _Result:
    def __init__(self, row=None, rows=None):
        self._row = row
        self._rows = [] if rows is None else rows

    def fetchone(self):
        return self._row

    def fetchall(self):
        return list(self._rows)

    def __iter__(self):
        return iter(self._rows)


class _GenerationDB:
    """In-memory SQL boundary recording POLICY_LOCK ownership and mutations."""

    def __init__(self):
        self.open_connections = 0
        self.lock_held = False
        self.lock_mode = None
        self.lock_acquisitions = []
        self.mutations = []
        self.access_version = 4
        self.fail_auth = False
        self.fail_admin = False
        self.fail_session = False
        self.handler = None

    def connect(self):
        return _GenerationConnection(self)


class _GenerationConnection:
    def __init__(self, db):
        self._db = db
        self._held_lock = False

    def __enter__(self):
        self._db.open_connections += 1
        return self

    def __exit__(self, *args):
        if self._held_lock:
            self._db.lock_held = False
            self._db.lock_mode = None
            self._held_lock = False
        self._db.open_connections -= 1
        return False

    def execute(self, sql, args=None):
        normalized = ' '.join(sql.split())
        if 'SELECT pg_advisory_xact_lock_shared(%s)' in normalized:
            self._held_lock = True
            self._db.lock_held = True
            self._db.lock_mode = 'shared'
            self._db.lock_acquisitions.append(('shared', args))
            return _Result({'?column?': 1})
        if 'SELECT pg_advisory_xact_lock(%s)' in normalized:
            self._held_lock = True
            self._db.lock_held = True
            self._db.lock_mode = 'exclusive'
            self._db.lock_acquisitions.append(('exclusive', args))
            return _Result({'?column?': 1})
        if normalized.startswith('SET LOCAL '):
            return _Result()
        if normalized.startswith('SELECT * FROM embedding_settings WHERE workspace_id='):
            return _Result(None)
        if normalized.startswith(('INSERT ', 'UPDATE ', 'DELETE ', 'DROP ', 'CREATE ', 'ALTER ')):
            self._db.mutations.append(normalized)
        if 'SELECT 1 FROM app_users WHERE id=%s AND NOT disabled' in normalized:
            return _Result(None if self._db.fail_auth else {'?column?': 1})
        if 'FROM workspace_members m JOIN app_users u' in normalized:
            return _Result(None if self._db.fail_admin else {'?column?': 1})
        if 'FROM sessions WHERE token=%s AND user_id=%s AND expires>' in normalized:
            return _Result(None if self._db.fail_session else {'?column?': 1})
        if 'SELECT m.role FROM workspace_members m WHERE m.workspace_id=%s AND m.user_id=%s' in normalized:
            return _Result({'role': 'owner'})
        if 'SELECT version FROM access_version WHERE id=1' in normalized:
            return _Result({'version': self._db.access_version})
        if 'SELECT id,parent_id,restricted,deleted FROM notes WHERE workspace_id=%s' in normalized:
            return _Result(rows=[])
        if 'FROM group_members' in normalized or 'FROM note_grants g JOIN notes n' in normalized or 'FROM note_shares s' in normalized:
            return _Result(rows=[])
        if self._db.handler is not None:
            result = self._db.handler(self, normalized, args)
            if result is not None:
                return result
        raise AssertionError('Unexpected SQL in generation unit fixture: ' + normalized)


class GenerationSwitchUnitTests(unittest.TestCase):
    def setUp(self):
        self.scope = AccessScope(Principal(OWNER, DEFAULT))
        self.gid = '00000000-0000-0000-0000-000000000123'
        self.active_id = '00000000-0000-0000-0000-000000000456'

    def test_status_fingerprint_io_runs_outside_shared_policy_lock(self):
        db = _GenerationDB()

        def handler(conn, sql, args):
            if 'FROM index_generations g LEFT JOIN' in sql:
                return _Result(rows=[])
            return None

        db.handler = handler
        calls = []

        def fingerprint(profile=None):
            self.assertFalse(db.lock_held)
            self.assertEqual(db.open_connections, 0)
            calls.append(profile)
            return 'model-' + str(profile)

        with patch.object(service, 'db', db.connect), \
                patch.object(service, 'embedding_version', side_effect=fingerprint), \
                patch.object(generations, 'active', return_value=None):
            result = service.status(self.scope)
        self.assertEqual(calls, [8, 16, 32])
        self.assertEqual([mode for mode, _ in db.lock_acquisitions], ['shared', 'shared'])
        self.assertFalse(db.lock_held)
        self.assertEqual(result['local_model_versions'], {'8': 'model-8', '16': 'model-16', '32': 'model-32'})

    def test_stalled_build_fingerprint_runs_outside_exclusive_policy_lock(self):
        db = _GenerationDB()
        entered = threading.Event()
        release = threading.Event()
        final_lock = []

        def handler(conn, sql, args):
            if 'SELECT count(*) AS n FROM index_generations WHERE workspace_id=%s' in sql:
                return _Result({'n': 0})
            if sql.startswith('INSERT INTO index_generations'):
                final_lock.append(db.lock_held and db.lock_mode == 'exclusive')
                return _Result()
            return None

        db.handler = handler

        def stalled(profile=None):
            entered.set()
            self.assertFalse(db.lock_held)
            self.assertEqual(db.open_connections, 0)
            if not release.wait(5):
                raise AssertionError('fingerprint fixture deadline')
            return 'fingerprint-v1'

        outcome = {}
        errors = []

        def run():
            try:
                outcome.update(service.control(
                    {'action': 'build', 'expected_active': None, 'batch_size': 32, 'model_version': 'fingerprint-v1'},
                    self.scope,
                ))
            except BaseException as error:
                errors.append(error)

        with patch.object(service, 'db', db.connect), \
                patch.object(service, 'embedding_version', side_effect=stalled), \
                patch.object(service, 'queue_sources'), \
                patch.object(generations, 'active', return_value=None), \
                patch.object(generations, 'building', return_value=None), \
                patch.object(generations, 'sources', return_value=[]), \
                patch.object(generations, 'ensure_active', return_value=None), \
                patch.object(generations, 'create_stage'):
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assertFalse(db.lock_held)
                self.assertEqual(db.open_connections, 0)
            finally:
                release.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertTrue(outcome['ok'])
        self.assertEqual([mode for mode, _ in db.lock_acquisitions], ['shared', 'exclusive'])
        self.assertEqual(final_lock, [True])

    def test_publish_fingerprint_io_runs_outside_exclusive_policy_lock(self):
        db = _GenerationDB()
        calls = []
        published = []

        def handler(conn, sql, args):
            if sql.startswith('SELECT status,batch_size,model_version FROM index_generations'):
                return _Result({'status': 'building', 'batch_size': 32, 'model_version': None})
            if sql.startswith('SELECT * FROM index_generations WHERE id=%s'):
                return _Result({
                    'id': self.gid, 'workspace_id': DEFAULT, 'model_version': 'fingerprint-v1',
                    'batch_size': 32, 'status': 'building', 'created': None, 'published': None,
                })
            return None

        db.handler = handler

        def fingerprint(profile=None):
            calls.append((profile, db.lock_held, db.open_connections))
            return 'fingerprint-v1'

        def publish(c, selected):
            self.assertTrue(db.lock_held)
            self.assertEqual(db.lock_mode, 'exclusive')
            published.append(str(selected['id']))

        with patch.object(service, 'db', db.connect), \
                patch.object(service, 'embedding_version', side_effect=fingerprint), \
                patch.object(generations, 'active', return_value={'id': self.active_id}), \
                patch.object(generations, 'publish', side_effect=publish):
            result = service.control(
                {'action': 'publish', 'generation_id': self.gid, 'expected_active': self.active_id},
                self.scope,
            )
        self.assertEqual(calls, [(32, False, 0)])
        self.assertEqual(published, [self.gid])
        self.assertTrue(result['ok'])
        self.assertEqual(db.mutations, [])

    def _publish_after_fingerprint_change(self, change):
        db = _GenerationDB()
        state = {'status': 'building'}

        def handler(conn, sql, args):
            if sql.startswith('SELECT status,batch_size,model_version FROM index_generations'):
                return _Result({'status': 'building', 'batch_size': 32, 'model_version': None})
            if sql.startswith('SELECT * FROM index_generations WHERE id=%s'):
                return _Result({
                    'id': self.gid, 'workspace_id': DEFAULT, 'model_version': 'fingerprint-v1',
                    'batch_size': 32, 'status': state['status'], 'created': None, 'published': None,
                })
            return None

        db.handler = handler

        def fingerprint(profile=None):
            self.assertFalse(db.lock_held)
            change(db, state)
            return 'fingerprint-v1'

        published = []
        with patch.object(service, 'db', db.connect), \
                patch.object(service, 'embedding_version', side_effect=fingerprint), \
                patch.object(generations, 'active', return_value={'id': self.active_id}), \
                patch.object(generations, 'publish', side_effect=lambda *a: published.append(a)):
            with self.assertRaises(HTTPException) as error:
                service.control(
                    {'action': 'publish', 'generation_id': self.gid, 'expected_active': self.active_id},
                    self.scope,
                )
        self.assertEqual(published, [])
        self.assertEqual(db.mutations, [])
        self.assertFalse(db.lock_held)
        return error.exception

    def test_post_fingerprint_auth_access_version_and_state_changes_reject(self):
        def revoke_admin(db, state):
            db.fail_admin = True

        denied = self._publish_after_fingerprint_change(revoke_admin)
        self.assertEqual(denied.status_code, 403)

        def bump_access_version(db, state):
            db.access_version += 1

        changed = self._publish_after_fingerprint_change(bump_access_version)
        self.assertEqual(changed.status_code, 409)
        self.assertEqual(changed.detail, 'Access changed; retry request')

        def change_status(db, state):
            state['status'] = 'retired'

        stale = self._publish_after_fingerprint_change(change_status)
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.detail, 'Generation lifecycle changed')

    def test_generation_errors_and_logs_do_not_leak_secret_body_or_tokens(self):
        secret_body = 'TOP_SECRET_GENERATION_BODY_9911'
        secret_token = 'TOP_SECRET_SESSION_TOKEN_8822'
        db = _GenerationDB()
        db.fail_admin = True
        scope = AccessScope(Principal(OWNER, DEFAULT), state={'auth_session': secret_token})
        logs = []

        class Capture(logging.Handler):
            def emit(self, record):
                logs.append(self.format(record))

        handler = Capture()
        root = logging.getLogger()
        root.addHandler(handler)
        previous_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            with patch.object(service, 'db', db.connect):
                with self.assertRaises(HTTPException) as error:
                    service.control(
                        {'action': 'publish', 'generation_id': 'bad', 'expected_active': None,
                         'note_body': secret_body},
                        scope,
                    )
        finally:
            root.removeHandler(handler)
            root.setLevel(previous_level)
        detail = str(error.exception.detail)
        for secret in (secret_body, secret_token):
            self.assertNotIn(secret, detail)
            self.assertFalse(any(secret in line for line in logs))

    def test_validate_rejects_pending_failed_mixed_or_missing_candidate_rows(self):
        note = {
            'id': '00000000-0000-0000-0000-000000000001', 'workspace_id': DEFAULT,
            'title': 'Synthetic', 'body': '# First\n' + ('alpha ' * 60) + '\n\n# Second\n' + ('beta ' * 60),
            'rev': 2, 'deleted': False,
        }
        item = identity(note, 0)
        base = {
            'notes': [note],
            'manifests': [{
                'note_id': note['id'], 'workspace_id': DEFAULT, 'revision': note['rev'],
                'content_sha256': item['content_sha256'], 'projection_sha256': item['projection_sha256'],
                'deleted': False,
            }],
            'states': [{
                'note_id': note['id'], 'workspace_id': DEFAULT, 'revision': note['rev'],
                'content_sha256': item['content_sha256'], 'projection_sha256': item['projection_sha256'],
                'model_version': 'model-v2',
            }],
            'jobs': [],
            'chunks': [{'note_id': note['id'], 'part': 0}, {'note_id': note['id'], 'part': 1}],
            'legacy': [{'note_id': note['id'], 'part': 0}, {'note_id': note['id'], 'part': 1}],
            'retrieval': [{'note_id': note['id'], 'part': 0}, {'note_id': note['id'], 'part': 1}],
            'bad_model': False,
            'bad_rev': False,
        }

        class TrackedRow(dict):
            def __init__(self, owner, label, values):
                super().__init__(values)
                self._owner = owner
                self._label = label

            def __getitem__(self, key):
                self._owner.reads.add(self._label + ':' + str(key))
                return super().__getitem__(key)

        class ValidateDB:
            def __init__(self):
                self.data = copy.deepcopy(base)
                self.touched = []
                self.reads = set()

            def rows(self, label, key):
                return [TrackedRow(self, label, row) for row in self.data[key]]

            def execute(self, sql, args=None):
                if sql.startswith('SELECT * FROM notes WHERE workspace_id='):
                    self.touched.append('notes')
                    return _Result(rows=self.rows('notes', 'notes'))
                if sql.startswith('SELECT * FROM index_generation_sources'):
                    self.touched.append('manifests')
                    return _Result(rows=self.rows('manifests', 'manifests'))
                if 'FROM knowledge_gen_' in sql and 'knowledge_state' in sql:
                    self.touched.append('states')
                    return _Result(rows=self.rows('states', 'states'))
                if sql.startswith('SELECT 1 FROM jobs j JOIN notes n'):
                    self.touched.append('jobs')
                    return _Result(rows=list(self.data['jobs'])[:1], row=(self.data['jobs'] or [None])[0])
                if 'SELECT note_id,part FROM' in sql and sql.endswith('.chunks'):
                    self.touched.append('chunks')
                    return _Result(rows=list(self.data['chunks']))
                if 'SELECT note_id,part FROM' in sql and sql.endswith('.knowledge_legacy_inputs'):
                    self.touched.append('legacy')
                    return _Result(rows=list(self.data['legacy']))
                if 'SELECT note_id,part FROM' in sql and sql.endswith('.retrieval_chunks'):
                    self.touched.append('retrieval')
                    return _Result(rows=list(self.data['retrieval']))
                if 'FROM knowledge_gen_' in sql and 'model_version<>%s' in sql:
                    self.touched.append('bad_model')
                    return _Result(row={'?column?': 1} if self.data['bad_model'] else None)
                if 'FROM knowledge_gen_' in sql and 'r.rev<>s.revision' in sql:
                    self.touched.append('bad_rev')
                    return _Result(row={'?column?': 1} if self.data['bad_rev'] else None)
                raise AssertionError(sql)

        generation = {'id': '00000000-0000-0000-0000-000000000123', 'workspace_id': DEFAULT, 'model_version': 'model-v2'}
        baseline = ValidateDB()
        self.assertTrue(generations.validate(baseline, generation))
        self.assertEqual(
            baseline.touched,
            ['notes', 'manifests', 'states', 'jobs', 'chunks', 'legacy', 'retrieval', 'bad_model', 'bad_rev'],
        )

        def add_job(data):
            data['jobs'].append({'note_id': note['id'], 'attempts': 6, 'error': 'projection_failed'})

        def mix_model(data):
            data['states'][0]['model_version'] = 'model-v1'

        def remove_legacy_part(data):
            data['legacy'] = [row for row in data['legacy'] if row['part'] == 0]

        def remove_retrieval_part(data):
            data['retrieval'] = [row for row in data['retrieval'] if row['part'] == 0]

        def stale_revision(data):
            data['bad_rev'] = True

        cases = [
            ('jobs', add_job, ['notes', 'manifests', 'states', 'jobs'], False),
            ('mixed_model', mix_model, ['notes', 'manifests', 'states', 'jobs'], True),
            ('missing_legacy', remove_legacy_part, ['notes', 'manifests', 'states', 'jobs', 'chunks', 'legacy'], True),
            ('missing_retrieval_part', remove_retrieval_part,
             ['notes', 'manifests', 'states', 'jobs', 'chunks', 'legacy', 'retrieval'], True),
            ('stale_revision', stale_revision,
             ['notes', 'manifests', 'states', 'jobs', 'chunks', 'legacy', 'retrieval', 'bad_model', 'bad_rev'], True),
        ]
        for kind, mutate, expected_touched, state_checked in cases:
            with self.subTest(kind=kind):
                db = ValidateDB()
                self.assertTrue(generations.validate(db, generation))
                db.touched.clear()
                db.reads.clear()
                mutate(db.data)
                self.assertFalse(generations.validate(db, generation))
                self.assertEqual(db.touched, expected_touched)
                self.assertEqual('states:model_version' in db.reads, state_checked)


@unittest.skipUnless(__import__('os').getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'isolated PostgreSQL fixture requires explicit opt-in')
class GenerationSwitchSQL(fixture._KnowledgeDatabaseFixture):
    def drain(self):
        self.due()
        for _ in range(20):
            if not worker.tick():
                return
        self.fail('fixture queue did not drain')

    def head(self):
        with self.db() as c:
            return str(generations.active(c, DEFAULT)['id'])

    def command(self, action, **values):
        return service.control(dict(action=action, expected_active=self.head(), **values), self.scope)

    def assert_policy_lock_available(self):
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

    def build_complete_candidate(self, model='fixture-model-v2'):
        with patch.object(worker, 'embedding_version', return_value=model), \
                patch.object(service, 'embedding_version', return_value=model):
            gid = self.command('build', model_version=model)['generation_id']
            self.drain()
        return gid

    def publish_candidate(self, gid, model='fixture-model-v2'):
        with patch.object(service, 'embedding_version', return_value=model):
            return self.command('publish', generation_id=gid)

    def test_real_pg_stalled_fingerprint_io_holds_no_policy_lock(self):
        self.drain()
        original = self.head()
        entered = threading.Event()
        release = threading.Event()

        def stalled(profile=None):
            entered.set()
            if not release.wait(10):
                raise AssertionError('fingerprint fixture deadline')
            return 'fixture-model-v1'

        outcome = {}
        errors = []

        def run():
            try:
                outcome.update(service.control({
                    'action': 'build', 'expected_active': original,
                    'batch_size': 32, 'model_version': 'fixture-model-v1',
                }, self.scope))
            except BaseException as error:
                errors.append(error)

        with patch.object(service, 'embedding_version', side_effect=stalled):
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assert_policy_lock_available()
            finally:
                release.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertTrue(outcome['ok'])
        self.assertEqual(self.head(), original)

        # Status fingerprints also run with no POLICY_LOCK holder.
        entered.clear()
        release.clear()
        status_out = []

        def stalled_status(profile=None):
            if not entered.is_set():
                entered.set()
                if not release.wait(10):
                    raise AssertionError('status fingerprint fixture deadline')
            return 'fixture-model-v1'

        with patch.object(service, 'embedding_version', side_effect=stalled_status):
            thread = threading.Thread(target=lambda: status_out.append(service.status(self.scope)))
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assert_policy_lock_available()
            finally:
                release.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(status_out[0]['local_model_versions']['32'], 'fixture-model-v1')

    def test_real_pg_publish_and_rollback_fingerprint_io_hold_no_policy_lock(self):
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()
        entered = threading.Event()
        release = threading.Event()

        def stalled(profile=None):
            entered.set()
            if not release.wait(10):
                raise AssertionError('publish fingerprint deadline')
            return 'fixture-model-v2'

        outcome = {}
        errors = []

        def run():
            try:
                outcome.update(service.control({
                    'action': 'publish', 'generation_id': gid, 'expected_active': original,
                }, self.scope))
            except BaseException as error:
                errors.append(error)

        with patch.object(service, 'embedding_version', side_effect=stalled):
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assert_policy_lock_available()
            finally:
                release.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertTrue(outcome['ok'])
        self.assertEqual(self.head(), gid)

        entered.clear()
        release.clear()
        rollback = []

        def stalled_rollback(profile=None):
            entered.set()
            if not release.wait(10):
                raise AssertionError('rollback fingerprint deadline')
            return 'fixture-model-v1'

        def rollback_run():
            try:
                rollback.append(service.control({
                    'action': 'rollback', 'generation_id': original, 'expected_active': gid,
                }, self.scope))
            except BaseException as error:
                errors.append(error)

        with patch.object(service, 'embedding_version', side_effect=stalled_rollback):
            thread = threading.Thread(target=rollback_run)
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assert_policy_lock_available()
            finally:
                release.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(rollback[0]['generation_id'], original)
        self.assertEqual(self.head(), original)

    def test_real_pg_post_fingerprint_access_version_change_rejects_publish(self):
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()

        def stalled(profile=None):
            with self.db() as c:
                c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
            return 'fixture-model-v2'

        with patch.object(service, 'embedding_version', side_effect=stalled):
            with self.assertRaises(HTTPException) as error:
                self.command('publish', generation_id=gid)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(error.exception.detail, 'Access changed; retry request')
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'building')
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM retrieval_chunks')}, {'fixture-model-v1'})

    def test_real_pg_post_fingerprint_session_expiry_rejects_publish(self):
        self.drain()
        original = self.head()
        token = 'generation-switch-session-secret'
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,clock_timestamp()+interval '1 hour',%s)",
                (token, 'synthetic', OWNER),
            )
        self.scope = AccessScope(Principal(OWNER, DEFAULT), state={'auth_session': token})
        gid = self.build_complete_candidate()

        def stalled(profile=None):
            with self.db() as c:
                c.execute("UPDATE sessions SET expires=clock_timestamp()-interval '1 microsecond' WHERE token=%s", (token,))
            return 'fixture-model-v2'

        with patch.object(service, 'embedding_version', side_effect=stalled):
            with self.assertRaises(HTTPException) as error:
                self.command('publish', generation_id=gid)
        self.assertEqual(error.exception.status_code, 401)
        self.assertNotIn(token, str(error.exception.detail))
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'building')
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})

    def test_real_pg_post_fingerprint_state_change_rejects_publish(self):
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()

        def stalled(profile=None):
            with self.db() as c:
                c.execute("UPDATE index_generations SET status='retired' WHERE id=%s", (gid,))
            return 'fixture-model-v2'

        with patch.object(service, 'embedding_version', side_effect=stalled):
            with self.assertRaises(HTTPException) as error:
                self.command('publish', generation_id=gid)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(error.exception.detail, 'Generation lifecycle changed')
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM retrieval_chunks')}, {'fixture-model-v1'})

    def test_real_pg_incomplete_mixed_or_failed_candidate_rejects_and_preserves_active(self):
        self.drain()
        original = self.head()
        for kind in ('pending_job', 'failed_job', 'mixed_model', 'missing_legacy'):
            with self.subTest(kind=kind):
                gid = self.build_complete_candidate()
                target = generations.schema(gid)
                with self.db() as c:
                    if kind == 'pending_job':
                        c.execute(
                            '''INSERT INTO jobs(note_id,wanted) VALUES(%s,1)
                               ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,error=NULL,cancelled=false''',
                            (self.nid,),
                        )
                    elif kind == 'failed_job':
                        c.execute(
                            '''INSERT INTO jobs(note_id,wanted) VALUES(%s,1)
                               ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=6,error='projection_failed',cancelled=false''',
                            (self.nid,),
                        )
                    elif kind == 'mixed_model':
                        c.execute(f"UPDATE {target}.knowledge_state SET model_version='fixture-model-v1' WHERE note_id=%s", (self.nid,))
                    else:
                        c.execute(f'DELETE FROM {target}.knowledge_legacy_inputs WHERE note_id=%s', (self.nid,))
                with self.assertRaises(HTTPException) as error:
                    self.publish_candidate(gid)
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(error.exception.detail, 'Generation sources are incomplete or changed')
                self.assertEqual(self.head(), original)
                with self.db() as c:
                    self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (original,)).fetchone()['status'], 'published')
                    self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'building')
                    self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})
                    self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM retrieval_chunks')}, {'fixture-model-v1'})
                    self.assertGreater(c.execute(f'SELECT count(*) AS n FROM {target}.retrieval_chunks').fetchone()['n'], 0)
                with self.db() as c:
                    c.execute('DELETE FROM jobs WHERE note_id=%s', (self.nid,))
                self.command('discard', generation_id=gid)
                self.drain()

    def test_real_pg_deleted_tombstone_candidate_rejects_stale_state_and_preserves_active(self):
        self.drain()
        deleted = store.save('Deleted', '# Tombstone\nsecret deleted body', scope=self.scope)
        self.drain()
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (deleted,)).fetchone()
        store.save('Deleted', note['body'], deleted, note['rev'], deleted=True, scope=self.scope)
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()
        target = generations.schema(gid)
        with self.db() as c:
            manifest = c.execute(
                'SELECT * FROM index_generation_sources WHERE generation_id=%s AND note_id=%s', (gid, deleted)
            ).fetchone()
            self.assertTrue(manifest['deleted'])
            c.execute(f'''INSERT INTO {target}.knowledge_state(
                note_id,workspace_id,revision,content_sha256,projection_sha256,model_version,policy_epoch,embedded,reused)
                VALUES(%s,%s,%s,%s,%s,'fixture-model-v2',0,0,0)''',
                (manifest['note_id'], manifest['workspace_id'], manifest['revision'],
                 manifest['content_sha256'], manifest['projection_sha256']))
        with self.assertRaises(HTTPException) as error:
            self.publish_candidate(gid)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(error.exception.detail, 'Generation sources are incomplete or changed')
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'building')
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})

    def test_real_pg_complete_candidate_cuts_over_and_rolls_back_cleanly(self):
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()
        self.assertEqual(self.head(), original)
        self.publish_candidate(gid)
        self.assertEqual(self.head(), gid)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (original,)).fetchone()['status'], 'retired')
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'published')
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v2'})
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM retrieval_chunks')}, {'fixture-model-v2'})
            self.assertEqual(c.execute('SELECT indexed FROM notes WHERE id=%s', (self.nid,)).fetchone()['indexed'],
                             c.execute('SELECT rev FROM notes WHERE id=%s', (self.nid,)).fetchone()['rev'])
            self.assertGreater(c.execute(f'SELECT count(*) AS n FROM {generations.schema(original)}.retrieval_chunks').fetchone()['n'], 0)
            self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
            c.execute('''INSERT INTO jobs(note_id,wanted) VALUES(%s,1)
                         ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,error=NULL''', (self.nid,))
        with self.assertRaises(HTTPException) as error:
            self.command('rollback', generation_id=original)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.head(), gid)
        with self.db() as c:
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v2'})
            c.execute('DELETE FROM jobs WHERE note_id=%s', (self.nid,))
        with patch.object(service, 'embedding_version', return_value='fixture-model-v1'):
            self.command('rollback', generation_id=original)
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (original,)).fetchone()['status'], 'published')
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'retired')
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')}, {'fixture-model-v1'})
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM retrieval_chunks')}, {'fixture-model-v1'})
            self.assertGreater(c.execute(f'SELECT count(*) AS n FROM {generations.schema(gid)}.retrieval_chunks').fetchone()['n'], 0)

    def test_real_pg_failed_cutover_keeps_active_vectors_and_retry_succeeds(self):
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()
        with self.db() as c:
            before_state = c.execute('SELECT note_id,revision,content_sha256,model_version FROM knowledge_state ORDER BY note_id').fetchall()
            before_chunks = c.execute('SELECT note_id,part,rev,model_version,input_sha256 FROM retrieval_chunks ORDER BY note_id,part').fetchall()
            before_legacy = c.execute('SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part').fetchall()
        normal_db = self.db

        class Fault:
            def __init__(inner):
                inner.base = normal_db()
            def __enter__(inner):
                inner.base.__enter__()
                return inner
            def __exit__(inner, *args):
                return inner.base.__exit__(*args)
            def execute(inner, sql, args=None):
                if sql.startswith('INSERT INTO ' + self.schema + '.chunks SELECT'):
                    return inner.base.execute('SELECT 1/0')
                return inner.base.execute(sql, args)

        with patch.object(service, 'db', Fault), patch.object(service, 'embedding_version', return_value='fixture-model-v2'):
            with self.assertRaises(psycopg.errors.DivisionByZero):
                self.command('publish', generation_id=gid)
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s', (gid,)).fetchone()['status'], 'building')
            self.assertEqual(c.execute('SELECT note_id,revision,content_sha256,model_version FROM knowledge_state ORDER BY note_id').fetchall(), before_state)
            self.assertEqual(c.execute('SELECT note_id,part,rev,model_version,input_sha256 FROM retrieval_chunks ORDER BY note_id,part').fetchall(), before_chunks)
            self.assertEqual(c.execute('SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part').fetchall(), before_legacy)
        self.publish_candidate(gid)
        self.assertEqual(self.head(), gid)

    def test_real_pg_publish_rejects_missing_part_in_each_staged_table(self):
        self.drain()
        body = '# First\n' + ('alpha ' * 60) + '\n\n# Second\n' + ('beta ' * 60)
        with self.db() as c:
            note = c.execute('SELECT title,body,rev FROM notes WHERE id=%s', (self.nid,)).fetchone()
        store.save(note['title'], body, self.nid, note['rev'], scope=self.scope)
        self.drain()
        original = self.head()
        with self.db() as c:
            before_chunks = c.execute(
                'SELECT note_id,part,embedding::text AS embedding FROM chunks ORDER BY note_id,part'
            ).fetchall()
            before_legacy = c.execute(
                'SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part'
            ).fetchall()
            before_retrieval = c.execute(
                '''SELECT note_id,part,rev,heading,content,model_version,embedding::text AS embedding,input_sha256
                   FROM retrieval_chunks ORDER BY note_id,part'''
            ).fetchall()
        self.assertEqual({row['part'] for row in before_chunks}, {0, 1})
        self.assertEqual({row['part'] for row in before_legacy}, {0, 1})
        self.assertEqual({row['part'] for row in before_retrieval}, {0, 1})
        for table in ('chunks', 'knowledge_legacy_inputs', 'retrieval_chunks'):
            with self.subTest(table=table):
                gid = self.build_complete_candidate()
                target = generations.schema(gid)
                with self.db() as c:
                    parts = {row['part'] for row in c.execute(
                        f'SELECT note_id,part FROM {target}.{table} WHERE note_id=%s', (self.nid,)
                    ).fetchall()}
                    self.assertEqual(parts, {0, 1})
                    c.execute(f'DELETE FROM {target}.{table} WHERE note_id=%s AND part=1', (self.nid,))
                with self.assertRaises(HTTPException) as error:
                    self.publish_candidate(gid)
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(error.exception.detail, 'Generation sources are incomplete or changed')
                self.assertEqual(self.head(), original)
                with self.db() as c:
                    self.assertFalse(read_service.generation_ready(c, [self.nid], 'fixture-model-v2'))
                    self.assertTrue(read_service.generation_ready(c, [self.nid], 'fixture-model-v1'))
                    self.assertEqual(c.execute(
                        'SELECT note_id,part,embedding::text AS embedding FROM chunks ORDER BY note_id,part'
                    ).fetchall(), before_chunks)
                    self.assertEqual(c.execute(
                        'SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part'
                    ).fetchall(), before_legacy)
                    self.assertEqual(c.execute(
                        '''SELECT note_id,part,rev,heading,content,model_version,embedding::text AS embedding,input_sha256
                           FROM retrieval_chunks ORDER BY note_id,part'''
                    ).fetchall(), before_retrieval)
                self.command('discard', generation_id=gid)
                self.drain()

    def test_real_pg_rollback_rejects_missing_part_in_each_retired_table(self):
        self.drain()
        body = '# First\n' + ('alpha ' * 60) + '\n\n# Second\n' + ('beta ' * 60)
        with self.db() as c:
            note = c.execute('SELECT title,body,rev FROM notes WHERE id=%s', (self.nid,)).fetchone()
        store.save(note['title'], body, self.nid, note['rev'], scope=self.scope)
        self.drain()
        original = self.head()
        gid = self.build_complete_candidate()
        self.publish_candidate(gid)
        self.assertEqual(self.head(), gid)
        target_prev = generations.schema(original)
        with self.db() as c:
            snapshots = {
                table: c.execute(f'SELECT * FROM {target_prev}.{table} ORDER BY note_id,part').fetchall()
                for table in ('chunks', 'knowledge_legacy_inputs', 'retrieval_chunks')
            }
            before_chunks = c.execute(
                'SELECT note_id,part,embedding::text AS embedding FROM chunks ORDER BY note_id,part'
            ).fetchall()
            before_legacy = c.execute(
                'SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part'
            ).fetchall()
            before_retrieval = c.execute(
                '''SELECT note_id,part,rev,heading,content,model_version,embedding::text AS embedding,input_sha256
                   FROM retrieval_chunks ORDER BY note_id,part'''
            ).fetchall()
        self.assertEqual({row['part'] for row in before_chunks}, {0, 1})
        self.assertEqual({row['part'] for row in before_legacy}, {0, 1})
        self.assertEqual({row['part'] for row in before_retrieval}, {0, 1})
        for table in ('chunks', 'knowledge_legacy_inputs', 'retrieval_chunks'):
            with self.subTest(table=table):
                with self.db() as c:
                    parts = {row['part'] for row in c.execute(
                        f'SELECT note_id,part FROM {target_prev}.{table} WHERE note_id=%s', (self.nid,)
                    ).fetchall()}
                    self.assertEqual(parts, {0, 1})
                    c.execute(f'DELETE FROM {target_prev}.{table} WHERE note_id=%s AND part=1', (self.nid,))
                with patch.object(service, 'embedding_version', return_value='fixture-model-v1'):
                    with self.assertRaises(HTTPException) as error:
                        self.command('rollback', generation_id=original)
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(error.exception.detail, 'Generation sources are incomplete or changed')
                self.assertEqual(self.head(), gid)
                with self.db() as c:
                    self.assertFalse(read_service.generation_ready(c, [self.nid], 'fixture-model-v1'))
                    self.assertTrue(read_service.generation_ready(c, [self.nid], 'fixture-model-v2'))
                    self.assertEqual(c.execute(
                        'SELECT note_id,part,embedding::text AS embedding FROM chunks ORDER BY note_id,part'
                    ).fetchall(), before_chunks)
                    self.assertEqual(c.execute(
                        'SELECT note_id,part,input_sha256 FROM knowledge_legacy_inputs ORDER BY note_id,part'
                    ).fetchall(), before_legacy)
                    self.assertEqual(c.execute(
                        '''SELECT note_id,part,rev,heading,content,model_version,embedding::text AS embedding,input_sha256
                           FROM retrieval_chunks ORDER BY note_id,part'''
                    ).fetchall(), before_retrieval)
                with self.db() as c:
                    c.execute(f'DELETE FROM {target_prev}.knowledge_legacy_inputs')
                    c.execute(f'DELETE FROM {target_prev}.retrieval_chunks')
                    c.execute(f'DELETE FROM {target_prev}.chunks')
                    for restore_table in ('chunks', 'knowledge_legacy_inputs', 'retrieval_chunks'):
                        for row in snapshots[restore_table]:
                            columns = list(row.keys())
                            c.execute(
                                f"INSERT INTO {target_prev}.{restore_table} ({','.join(columns)}) "
                                f"VALUES ({','.join(['%s'] * len(columns))})",
                                [row[column] for column in columns],
                            )
        with patch.object(service, 'embedding_version', return_value='fixture-model-v1'):
            self.command('rollback', generation_id=original)
        self.assertEqual(self.head(), original)

    def test_real_pg_errors_and_logs_do_not_leak_secret_body_or_tokens(self):
        self.drain()
        secret_body = 'TOP_SECRET_GENERATION_BODY_9911'
        secret_title = 'SECRET_GENERATION_TITLE_8822'
        secret_token = 'SECRET_SESSION_TOKEN_7733'
        with self.db() as c:
            note = c.execute('SELECT title,body,rev FROM notes WHERE id=%s', (self.nid,)).fetchone()
        store.save(secret_title, secret_body, self.nid, note['rev'], scope=self.scope)
        self.drain()
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,clock_timestamp()+interval '1 hour',%s)",
                (secret_token, 'synthetic', OWNER),
            )
        self.scope = AccessScope(Principal(OWNER, DEFAULT), state={'auth_session': secret_token})
        original = self.head()
        gid = self.build_complete_candidate()
        with self.db() as c:
            c.execute(
                '''INSERT INTO jobs(note_id,wanted) VALUES(%s,1)
                   ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=6,error='projection_failed',cancelled=false''',
                (self.nid,),
            )
        logs = []

        class Capture(logging.Handler):
            def emit(self, record):
                logs.append(self.format(record))

        handler = Capture()
        root = logging.getLogger()
        root.addHandler(handler)
        previous_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            with self.assertRaises(HTTPException) as error:
                self.publish_candidate(gid)
        finally:
            root.removeHandler(handler)
            root.setLevel(previous_level)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(error.exception.detail, 'Generation sources are incomplete or changed')
        for secret in (secret_body, secret_title, secret_token):
            self.assertNotIn(secret, str(error.exception.detail))
            self.assertFalse(any(secret in line for line in logs))
        self.assertEqual(self.head(), original)


if __name__ == '__main__':
    unittest.main()
