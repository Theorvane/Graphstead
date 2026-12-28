"""Opt-in fresh PostgreSQL queue/policy evidence, NOT pgvector/S3/Neo4j acceptance.

GRAPHSTEAD_TEST_POSTGRES=1 runs only a new private Unix-socket cluster owned by
this test. Vector columns/casts use text fixtures; embedding and graph adapters
are injected. No existing server, Docker project or note is accessed.
"""
import ast
import contextlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch
import psycopg
from psycopg.rows import dict_row
from fastapi import HTTPException
from app import store, worker, knowledge_service, read_service, access, generation_service, index_generations
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import OWNER, DEFAULT
from app.knowledge_migration import rollback


class SQLFixture:
    def __init__(self, connection): self.connection = connection
    def execute(self, sql, args=None):
        return self.connection.execute(sql.replace('vector(384)', 'text').replace('::vector', '::text'), args)
    def transaction(self): return self.connection.transaction()
    def __enter__(self): self.connection.__enter__(); return self
    def __exit__(self, *args): return self.connection.__exit__(*args)


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'isolated PostgreSQL fixture requires explicit opt-in')
class _KnowledgeDatabaseFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ('initdb', 'pg_ctl'):
            if not shutil.which(tool): raise unittest.SkipTest('local PostgreSQL tools unavailable')
        cls.temp = tempfile.TemporaryDirectory(prefix='graphstead-knowledge-sql-', dir='/tmp')
        cls.root = Path(cls.temp.name)
        cls.data = cls.root/'data'; cls.socket = cls.root/'socket'; cls.socket.mkdir(mode=0o700)
        subprocess.run(['initdb', '-D', str(cls.data), '-A', 'trust', '--no-locale', '-E', 'UTF8'], check=True, capture_output=True)
        cls.start()
        with psycopg.connect(host=str(cls.socket), port=15439, dbname='postgres') as c:
            c.execute('CREATE EXTENSION pg_trgm')

    @classmethod
    def start(cls):
        subprocess.run(['pg_ctl', '-D', str(cls.data), '-l', str(cls.root/'postgres.log'), '-o', f"-k {cls.socket} -h '' -p 15439", '-w', 'start'], check=True, capture_output=True)

    @classmethod
    def tearDownClass(cls):
        try: subprocess.run(['pg_ctl', '-D', str(cls.data), '-m', 'fast', '-w', 'stop'], check=True, capture_output=True)
        finally: cls.temp.cleanup()

    def db(self):
        return SQLFixture(psycopg.connect(host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public', row_factory=dict_row))

    def setUp(self):
        self.schema = 'fixture_' + uuid.uuid4().hex
        self.scope = AccessScope(Principal(OWNER, DEFAULT))
        with self.db() as c:
            c.execute('CREATE SCHEMA '+self.schema)
            # Use the actual initial table definitions with only vector type
            # adapted; all migration/trigger/queue SQL is the production source.
            tree = ast.parse(Path(store.__file__).read_text())
            sql = next(node.value for node in ast.walk(tree) if isinstance(node, ast.Constant)
                and isinstance(node.value, str) and 'CREATE TABLE IF NOT EXISTS notes(' in node.value)
            c.execute(sql)
            migrate(c)
            migrate(c)  # resumable/idempotent migration entry
        self.objects = {}
        class S3:
            def put_object(inner, **kw): self.objects[kw['Key']] = kw['Body']
            def delete_object(inner, **kw): self.objects.pop(kw['Key'], None)
        self.patches = contextlib.ExitStack()
        for module in (store, worker, knowledge_service, read_service, access, generation_service):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.object(store, 's3', return_value=S3()))
        self.patches.enter_context(patch.object(worker, 'embedding_version', return_value='fixture-model-v1'))
        self.patches.enter_context(patch.object(generation_service, 'embedding_version', return_value='fixture-model-v1'))
        self.embedding = self.patches.enter_context(patch.object(worker, 'embed_many', side_effect=lambda texts, **kw: [[0.0]*384 for _ in texts]))
        self.patches.enter_context(patch.object(worker, 'project_graph'))
        self.patches.enter_context(patch.object(worker, 'reconcile'))
        self.nid = store.save('Synthetic', '\ufeff# First\r\nCafe\u0301\r\n\r\n# Second\r\nbeta [[Other]]', scope=self.scope)

    def tearDown(self):
        self.patches.close()
        with self.db() as c:
            for row in c.execute('SELECT id FROM index_generations').fetchall():
                c.execute('DROP SCHEMA '+index_generations.schema(row['id'])+' CASCADE')
            c.execute('DROP SCHEMA '+self.schema+' CASCADE')

    def due(self):
        with self.db() as c:
            # Insert/reset debounce is intentionally not bypassed in production.
            c.execute('ALTER TABLE jobs DISABLE TRIGGER knowledge_job_reset')
            c.execute("UPDATE jobs SET next_try=clock_timestamp()-interval '1 second'")
            c.execute('ALTER TABLE jobs ENABLE TRIGGER knowledge_job_reset')

class KnowledgeSQL(_KnowledgeDatabaseFixture):
    def test_save_coalescing_incremental_and_status_controls(self):
        original = next(iter(self.objects.values()))
        store.save('Synthetic', original.decode()+'!', self.nid, 1, scope=self.scope)
        with self.db() as c:
            job = c.execute('SELECT * FROM jobs').fetchone()
            self.assertEqual(job['wanted'], 2)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM jobs').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM versions').fetchone()['n'], 2)
        self.due(); self.assertTrue(worker.tick())
        self.assertFalse(worker.tick())
        status = knowledge_service.status(self.nid, self.scope)
        self.assertEqual(status['state'], 'ready')
        self.assertEqual(status['projection']['revision'], 2)
        knowledge_service.control(self.nid, 'retry', 2, self.scope)
        self.due(); worker.tick()
        status = knowledge_service.status(self.nid, self.scope)
        self.assertEqual(status['projection']['embedded'], 0)
        self.assertGreater(status['projection']['reused'], 0)
        knowledge_service.control(self.nid, 'retry', 2, self.scope)
        knowledge_service.control(self.nid, 'cancel', 2, self.scope)
        self.assertEqual(knowledge_service.status(self.nid, self.scope)['state'], 'needs_attention')
        store.save('Synthetic', original.decode(), self.nid, 2, scope=self.scope)
        with self.db() as c: self.assertFalse(c.execute('SELECT cancelled FROM jobs').fetchone()['cancelled'])
        self.assertEqual(list(self.objects.values())[-1], original)

    def test_dead_letter_retry_and_sanitized_evidence(self):
        with patch.object(worker, 'project_graph', side_effect=RuntimeError('secret fixture text')):
            for attempt in range(6):
                self.due(); self.assertTrue(worker.tick())
        self.due(); self.assertFalse(worker.tick())
        status = knowledge_service.status(self.nid, self.scope)
        self.assertEqual(status['state'], 'needs_attention')
        self.assertEqual(status['job']['attempts'], 6)
        self.assertEqual(status['failures'][0]['code'], 'projection_failed')
        self.assertNotIn('secret', str(status))
        knowledge_service.control(self.nid, 'retry', 1, self.scope)
        self.due(); worker.tick()
        self.assertEqual(knowledge_service.status(self.nid, self.scope)['state'], 'ready')

    def test_crash_restart_and_partial_graph_commit_replay(self):
        self.due()
        with patch.object(worker, 'project_graph', side_effect=SystemExit('simulated crash')):
            with self.assertRaises(SystemExit): worker.tick()
        # Real PostgreSQL restart of this owned disposable fixture only.
        subprocess.run(['pg_ctl', '-D', str(self.data), '-m', 'fast', '-w', 'stop'], check=True, capture_output=True)
        self.start()
        with self.db() as c:
            self.assertEqual(c.execute('SELECT attempts FROM jobs').fetchone()['attempts'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM retrieval_chunks').fetchone()['n'], 0)
        graph_commits = []
        with patch.object(worker, 'project_graph', side_effect=lambda n: graph_commits.append((str(n['id']), n['rev']))), \
             patch.object(worker, 'reconcile', side_effect=RuntimeError('SQL later stage failed')):
            worker.tick()
        self.due()
        with patch.object(worker, 'project_graph', side_effect=lambda n: graph_commits.append((str(n['id']), n['rev']))):
            worker.tick()
        self.assertEqual(graph_commits, [(self.nid, 1), (self.nid, 1)])
        self.assertEqual(knowledge_service.status(self.nid, self.scope)['state'], 'ready')

    def test_out_of_order_jobs_and_future_revision_rejection(self):
        store.save('Synthetic', 'new body', self.nid, 1, scope=self.scope)
        with self.db() as c: c.execute('UPDATE jobs SET wanted=1')
        self.due(); worker.tick()
        self.assertEqual(knowledge_service.status(self.nid, self.scope)['projection']['revision'], 2)
        knowledge_service.control(self.nid, 'retry', 2, self.scope)
        with self.db() as c: c.execute('UPDATE jobs SET wanted=99')
        self.due()
        with patch.object(worker, 'project_graph') as graph:
            worker.tick(); graph.assert_not_called()
        with self.db() as c: self.assertEqual(c.execute('SELECT wanted FROM jobs').fetchone()['wanted'], 99)

    def test_rbac_revocation_default_deny_and_offline_sources(self):
        user = str(uuid.uuid4()); other = str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (user, 'synthetic-viewer'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, user))
            c.execute('INSERT INTO workspaces VALUES(%s,%s)', (other, 'Other workspace'))
        viewer = AccessScope(Principal(user, DEFAULT))
        self.assertEqual(knowledge_service.status(self.nid, viewer)['state'], 'compiling')
        with self.assertRaises(HTTPException): knowledge_service.control(self.nid, 'retry', 1, viewer)
        with self.assertRaises(HTTPException): knowledge_service.status(self.nid, AccessScope(Principal(user, other)))
        with patch.object(read_service, 'embed', side_effect=AssertionError('model network')), \
             patch.object(read_service, 'graph', side_effect=AssertionError('graph network')):
            self.assertTrue(read_service.search_notes('beta', 'keyword', viewer))
            self.assertEqual(len(read_service.graph_data(viewer)['nodes']), 1)
        with self.db() as c: c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
        with self.assertRaises(HTTPException): knowledge_service.status(self.nid, viewer)
        self.assertFalse(read_service.search_notes('beta', 'keyword', viewer))
        self.assertEqual(read_service.graph_data(viewer), {'nodes': [], 'edges': []})

    def test_tombstone_cleanup_artifact_invalidation_and_rollback_guard(self):
        artifact = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO knowledge_artifacts VALUES(%s,%s,'summary','current','fixture',1,'{}')", (artifact, DEFAULT))
            c.execute('INSERT INTO knowledge_artifact_sources VALUES(%s,%s,%s,1,%s,%s)', (artifact, DEFAULT, self.nid, 'hash', 'section'))
        self.due(); worker.tick()
        with self.db() as c:
            source = c.execute('SELECT title,body FROM notes WHERE id=%s', (self.nid,)).fetchone()
        store.save(source['title'], source['body'], self.nid, 1, deleted=True, scope=self.scope)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT status FROM knowledge_artifacts').fetchone()['status'], 'invalidated')
        self.due(); worker.tick()
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM retrieval_chunks').fetchone()['n'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM knowledge_artifacts').fetchone()['n'], 0)
            with self.assertRaises(ValueError): rollback(c)
        with self.assertRaises(HTTPException): knowledge_service.status(self.nid, self.scope)

    def test_live_policy_gate_serializes_projection_and_revocation(self):
        entered = threading.Event(); release = threading.Event(); revoked = threading.Event()
        errors = []
        def projection(note):
            entered.set()
            if not release.wait(5): raise AssertionError('fixture release timed out')
        def consume():
            try: worker.tick()
            except BaseException as error: errors.append(type(error).__name__)
        def revoke():
            try:
                with self.db() as c:
                    c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
                revoked.set()
            except BaseException as error: errors.append(type(error).__name__)
        self.due()
        with patch.object(worker, 'project_graph', side_effect=projection):
            consumer = threading.Thread(target=consume)
            consumer.start()
            self.assertTrue(entered.wait(5))
            revoker = threading.Thread(target=revoke)
            revoker.start()
            self.assertFalse(revoked.wait(.1))
            release.set()
            consumer.join(5); revoker.join(5)
        self.assertFalse(consumer.is_alive() or revoker.is_alive())
        self.assertFalse(errors)
        self.assertTrue(revoked.is_set())

    def test_status_cannot_stamp_revoked_metadata_with_new_policy_epoch(self):
        authorized = threading.Event(); release = threading.Event(); revoked = threading.Event()
        errors = []; result = []; stamp = {}
        class PausedScope(AccessScope):
            def require(inner, *args, **kwargs):
                value = super().require(*args, **kwargs)
                authorized.set()
                if not release.wait(5): raise AssertionError('fixture release timed out')
                return value
        scope = PausedScope(Principal(OWNER, DEFAULT), state=stamp)
        def expose():
            try: result.append(knowledge_service.status(self.nid, scope))
            except BaseException as error: errors.append(type(error).__name__)
        def revoke():
            try:
                with self.db() as c:
                    c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
                revoked.set()
            except BaseException as error: errors.append(type(error).__name__)
        reader = threading.Thread(target=expose); reader.start()
        self.assertTrue(authorized.wait(5))
        writer = threading.Thread(target=revoke); writer.start()
        self.assertFalse(revoked.wait(.1))
        release.set(); reader.join(5); writer.join(5)
        self.assertFalse(reader.is_alive() or writer.is_alive())
        self.assertFalse(errors)
        self.assertTrue(result and revoked.is_set())
        with self.db() as c:
            # Existing PolicyBoundary compares these epochs and rejects this
            # buffered response after the later revocation commits.
            self.assertLess(stamp['policy_version'], access.version(c))

    def test_mixed_or_incomplete_model_generation_rejects_corpus_queries(self):
        self.due(); worker.tick()
        with self.db() as c:
            self.assertTrue(read_service.generation_ready(c, [self.nid], 'fixture-model-v1'))
            self.assertFalse(read_service.generation_ready(c, [self.nid], 'fixture-model-v2'))
            self.assertTrue(read_service.generation_ready(c, [], 'fixture-model-v2'))
        with patch.object(read_service, 'embedding_version', return_value='fixture-model-v2'), \
             patch.object(read_service, 'embed', side_effect=AssertionError('mixed-generation inference')):
            self.assertTrue(read_service.search_notes('beta', 'hybrid', self.scope))
            with self.assertRaises(HTTPException) as error:
                read_service.search_notes('beta', 'semantic', self.scope)
            self.assertEqual(error.exception.status_code, 503)


if __name__ == '__main__': unittest.main()
