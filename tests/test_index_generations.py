"""Actual isolated SQL generation transactions; vectors/graph/S3 are fixtures."""
import uuid
import threading
from unittest.mock import patch
from fastapi import HTTPException
import psycopg
from app import worker, store, generation_service as service, index_generations as generations, read_service, access
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT, OWNER
import test_knowledge_sql as fixture


class IndexGenerations(fixture._KnowledgeDatabaseFixture):
    def test_session_expiry_during_publish_rolls_back_all_changes(self):
        self.drain();original=self.head()
        with self.db() as c:
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES('generation-session','synthetic',clock_timestamp()+interval '1 hour',%s)", (OWNER,))
        self.scope=AccessScope(self.scope.principal,state={'auth_session':'generation-session'})
        with patch.object(worker,'embedding_version',return_value='fixture-model-v2'),patch.object(service,'embedding_version',return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id'];self.drain()
            publish=generations.publish
            def expire_after_publish(c, selected):
                publish(c,selected)
                # Expiry is after transaction start but before current wall
                # time: authenticate(now()) alone would incorrectly accept it.
                c.execute("UPDATE sessions SET expires=clock_timestamp()-interval '1 microsecond' WHERE token='generation-session'")
            with patch.object(generations,'publish',side_effect=expire_after_publish):
                with self.assertRaises(HTTPException) as failure:self.command('publish',generation_id=gid)
            self.assertEqual(failure.exception.status_code,401)
            self.assertEqual(self.head(),original)
            with self.db() as c:
                self.assertEqual(c.execute('SELECT model_version FROM knowledge_state').fetchone()['model_version'],'fixture-model-v1')
                self.assertEqual(c.execute('SELECT status FROM index_generations WHERE id=%s',(gid,)).fetchone()['status'],'building')
            self.command('publish',generation_id=gid)

    def drain(self):
        self.due()
        for _ in range(20):
            if not worker.tick():return
        self.fail('fixture queue did not drain')

    def head(self):
        with self.db() as c:return str(generations.active(c, DEFAULT)['id'])

    def command(self, action, **values):
        return service.control(dict(action=action, expected_active=self.head(), **values), self.scope)

    def test_stage_is_not_current_and_publish_is_whole_corpus(self):
        self.drain()
        peer=store.save('Peer', '# Peer\nunchanged', scope=self.scope);self.drain()
        original=self.head()
        with patch.object(worker, 'embedding_version', return_value='fixture-model-v2'), patch.object(service, 'embedding_version', return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id']
            self.due();self.assertTrue(worker.tick())
            self.assertEqual(self.head(),original)
            with self.assertRaises(HTTPException):self.command('publish',generation_id=gid)
            with self.db() as c:
                self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')},{'fixture-model-v1'})
                self.assertFalse(read_service.generation_ready(c,[self.nid,peer],'fixture-model-v2'))
            self.assertTrue(worker.tick())
            self.command('publish',generation_id=gid)
        self.assertEqual(self.head(),gid)
        with self.db() as c:
            self.assertEqual({r['model_version'] for r in c.execute('SELECT * FROM knowledge_state')},{'fixture-model-v2'})
            self.assertTrue(read_service.generation_ready(c,[self.nid,peer],'fixture-model-v2'))

    def test_changed_source_and_tombstone_invalidate_stage_and_rollback(self):
        self.drain();original=self.head()
        with patch.object(worker,'embedding_version',return_value='fixture-model-v2'),patch.object(service,'embedding_version',return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id'];self.drain()
            body='\ufeff# Changed\r\nCafe\u0301 preserved'
            store.save('Synthetic',body,self.nid,1,scope=self.scope)
            with self.assertRaises(HTTPException):self.command('publish',generation_id=gid)
            self.drain();self.command('publish',generation_id=gid)
        with self.assertRaises(HTTPException):self.command('rollback',generation_id=original)
        store.save('Synthetic',body,self.nid,2,deleted=True,scope=self.scope)
        self.drain()
        with self.db() as c:
            for row in c.execute('SELECT id FROM index_generations'):
                for table in ('chunks','retrieval_chunks'):
                    self.assertEqual(c.execute('SELECT count(*) AS n FROM '+generations.schema(row['id'])+'.'+table).fetchone()['n'],0)

    def test_restart_then_rollback_and_policy_epoch_fence(self):
        self.drain();original=self.head()
        with self.db() as c:before=access.version(c)
        with patch.object(worker,'embedding_version',return_value='fixture-model-v2'),patch.object(service,'embedding_version',return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id'];self.drain()
            import subprocess
            subprocess.run(['pg_ctl','-D',str(self.data),'-m','fast','-w','stop'],check=True,capture_output=True)
            self.start();self.command('publish',generation_id=gid)
        self.command('rollback',generation_id=original)
        self.assertEqual(self.head(),original)
        with self.db() as c:
            self.assertGreaterEqual(access.version(c),before+2)
            self.assertTrue(read_service.generation_ready(c,[self.nid],'fixture-model-v1'))
            self.assertFalse(read_service.generation_ready(c,[self.nid],'fixture-model-v2'))

    def test_publication_sql_failure_rolls_back_head_and_projection(self):
        self.drain();original=self.head()
        with patch.object(worker,'embedding_version',return_value='fixture-model-v2'),patch.object(service,'embedding_version',return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id'];self.drain()
            normal_db=self.db
            class Fault:
                def __init__(inner):inner.base=normal_db()
                def __enter__(inner):inner.base.__enter__();return inner
                def __exit__(inner,*args):return inner.base.__exit__(*args)
                def execute(inner,sql,args=None):
                    if sql.startswith('INSERT INTO '+self.schema+'.chunks SELECT'):return inner.base.execute('SELECT 1/0')
                    return inner.base.execute(sql,args)
            with patch.object(service,'db',Fault):
                with self.assertRaises(psycopg.errors.DivisionByZero):self.command('publish',generation_id=gid)
            self.assertEqual(self.head(),original)
            with self.db() as c:self.assertEqual(c.execute('SELECT model_version FROM knowledge_state').fetchone()['model_version'],'fixture-model-v1')
            self.command('publish',generation_id=gid)

    def test_owner_scope_and_cross_tenant_generation_default_deny(self):
        self.drain();uid=str(uuid.uuid4());wid=str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)',(uid,'generation-viewer'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')",(DEFAULT,uid))
            c.execute('INSERT INTO workspaces VALUES(%s,%s)',(wid,'Other'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')",(wid,OWNER))
        with self.assertRaises(HTTPException):service.status(AccessScope(Principal(uid,DEFAULT)))
        with self.assertRaises(HTTPException) as denied:
            service.control({'action':'publish','generation_id':self.head(),'expected_active':None},AccessScope(Principal(OWNER,wid)))
        self.assertEqual(denied.exception.status_code,404)

    def test_discard_and_generation_budget_preserve_active(self):
        self.drain()
        for _ in range(generations.MAX_GENERATIONS-1):
            gid=self.command('build',model_version='fixture-model-v1')['generation_id'];self.drain();self.command('publish',generation_id=gid)
        current=self.head()
        with self.assertRaises(HTTPException):self.command('build',model_version='fixture-model-v1')
        with self.assertRaises(HTTPException):self.command('discard',generation_id=current)
        with self.db() as c:retired=c.execute("SELECT id FROM index_generations WHERE status='retired' ORDER BY created LIMIT 1").fetchone()['id']
        self.command('discard',generation_id=str(retired))
        self.command('build',model_version='fixture-model-v1')
        self.assertEqual(self.head(),current)

    def test_older_or_unfenced_projection_writer_fails_closed(self):
        self.drain();original=self.head()
        with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):
            with self.db() as c:c.execute("UPDATE knowledge_state SET model_version='other'")
        self.assertEqual(self.head(),original)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT model_version FROM knowledge_state').fetchone()['model_version'],'fixture-model-v1')

    def test_readers_observe_old_corpus_until_atomic_commit(self):
        self.drain();store.save('Peer','second source',scope=self.scope);self.drain();old=self.head()
        entered=threading.Event();release=threading.Event();errors=[]
        with patch.object(worker,'embedding_version',return_value='fixture-model-v2'),patch.object(service,'embedding_version',return_value='fixture-model-v2'):
            gid=self.command('build',model_version='fixture-model-v2')['generation_id'];self.drain();normal_db=self.db
            class Paused:
                def __init__(inner):inner.base=normal_db();inner.paused=False
                def __enter__(inner):inner.base.__enter__();return inner
                def __exit__(inner,*args):return inner.base.__exit__(*args)
                def execute(inner,sql,args=None):
                    result=inner.base.execute(sql,args)
                    if sql.startswith('DELETE FROM '+self.schema+'.knowledge_state') and not inner.paused:
                        inner.paused=True;entered.set()
                        if not release.wait(5):raise RuntimeError('fixture timeout')
                    return result
            def publish():
                try:service.control({'action':'publish','expected_active':old,'generation_id':gid},self.scope)
                except BaseException as error:errors.append(type(error).__name__)
            with patch.object(service,'db',Paused):
                thread=threading.Thread(target=publish);thread.start()
                self.assertTrue(entered.wait(5))
                try:
                    with self.db() as c:
                        rows=c.execute('SELECT model_version FROM knowledge_state').fetchall()
                        self.assertEqual(len(rows),2);self.assertEqual({r['model_version'] for r in rows},{'fixture-model-v1'})
                    self.assertEqual(self.head(),old)
                finally:release.set();thread.join(5)
            self.assertFalse(thread.is_alive());self.assertFalse(errors)
        self.assertEqual(self.head(),gid)

    def test_current_owner_revocation_denies_publication(self):
        self.drain()
        gid=self.command('build',model_version='fixture-model-v1')['generation_id'];self.drain()
        other=str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)',(other,'other-owner'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')",(DEFAULT,other))
            c.execute("UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",(DEFAULT,OWNER))
        with self.assertRaises(HTTPException) as denied:self.command('publish',generation_id=gid)
        self.assertEqual(denied.exception.status_code,403)

    def test_missing_or_stale_staged_vectors_cannot_be_published(self):
        self.drain()
        gid=self.command('build',model_version='fixture-model-v1')['generation_id'];self.drain()
        with self.db() as c:c.execute('UPDATE '+generations.schema(gid)+'.retrieval_chunks SET rev=99')
        with self.assertRaises(HTTPException):self.command('publish',generation_id=gid)
        with self.db() as c:c.execute('DELETE FROM '+generations.schema(gid)+'.retrieval_chunks')
        with self.assertRaises(HTTPException):self.command('publish',generation_id=gid)

    def test_generation_status_counts_only_currently_readable_sources(self):
        self.drain()
        self.command('build',model_version='fixture-model-v1');self.drain()
        self.assertTrue(any(row['staged']==1 for row in service.status(self.scope)['generations']))
        with self.db() as c:note=c.execute('SELECT title,body FROM notes WHERE id=%s',(self.nid,)).fetchone()
        store.save(note['title'],note['body'],self.nid,1,deleted=True,scope=self.scope);self.drain()
        self.assertTrue(all(row['staged']==0 for row in service.status(self.scope)['generations']))
