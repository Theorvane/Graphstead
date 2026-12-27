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
    def test_discard_before_or_after_staging_is_safe_and_retry_has_no_effect(self):
        self.drain()
        for staged in (False,True):
            with self.subTest(staged=staged):
                gid=self.command('build',model_version='fixture-model-v1')['generation_id']
                if staged:self.drain()
                calls=self.embedding.call_count
                self.command('discard',generation_id=gid)
                with self.db() as c:
                    before=c.execute('SELECT * FROM jobs WHERE note_id=%s',(self.nid,)).fetchone()
                    self.assertEqual(before['wanted'],1)
                    self.assertEqual(c.execute('SELECT count(*) AS n FROM jobs').fetchone()['n'],1)
                with self.assertRaises(HTTPException) as retry:self.command('discard',generation_id=gid)
                self.assertEqual(retry.exception.status_code,404)
                with self.db() as c:self.assertEqual(c.execute('SELECT * FROM jobs WHERE note_id=%s',(self.nid,)).fetchone(),before)
                self.drain()
                self.assertEqual(self.embedding.call_count,calls)  # Active unchanged inputs reused.
                with self.db() as c:self.assertTrue(read_service.generation_ready(c,[self.nid],'fixture-model-v1'))

    def test_discard_requeue_is_workspace_scoped_and_preserves_tombstone(self):
        self.drain();wid=str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO workspaces VALUES(%s,%s)',(wid,'Other'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')",(wid,OWNER))
        foreign=store.save('Other','unchanged foreign queue',scope=AccessScope(Principal(OWNER,wid)))
        with self.db() as c:before=c.execute('SELECT * FROM jobs WHERE note_id=%s',(foreign,)).fetchone()
        gid=self.command('build',model_version='fixture-model-v1')['generation_id']
        with self.db() as c:note=c.execute('SELECT * FROM notes WHERE id=%s',(self.nid,)).fetchone()
        store.save(note['title'],note['body'],self.nid,1,deleted=True,scope=self.scope)
        self.command('discard',generation_id=gid)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT * FROM jobs WHERE note_id=%s',(foreign,)).fetchone(),before)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s',(self.nid,)).fetchone()['wanted'],2)
        self.drain()
        with self.db() as c:
            deleted=c.execute('SELECT rev,indexed,deleted FROM notes WHERE id=%s',(self.nid,)).fetchone()
            self.assertTrue(deleted['deleted']);self.assertEqual(deleted['indexed'],deleted['rev'])
            self.assertFalse(c.execute('SELECT 1 FROM retrieval_chunks WHERE note_id=%s',(self.nid,)).fetchone())

    def test_discard_role_denial_and_commit_expiry_keep_stage_and_queue(self):
        self.drain();gid=self.command('build',model_version='fixture-model-v1')['generation_id'];self.drain()
        with self.db() as c:c.execute("UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",(DEFAULT,OWNER))
        with self.assertRaises(HTTPException) as denied:self.command('discard',generation_id=gid)
        self.assertEqual(denied.exception.status_code,403)
        with self.db() as c:
            self.assertEqual(str(generations.building(c,DEFAULT)['id']),gid)
            self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
            c.execute("UPDATE workspace_members SET role='owner' WHERE workspace_id=%s AND user_id=%s",(DEFAULT,OWNER))
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES('discard-session','synthetic',clock_timestamp()+interval '1 hour',%s)",(OWNER,))
        self.scope=AccessScope(self.scope.principal,state={'auth_session':'discard-session'})
        queue=service.queue_sources
        def expire(c,wid):
            queue(c,wid)
            c.execute("UPDATE sessions SET expires=clock_timestamp()-interval '1 microsecond' WHERE token='discard-session'")
        with patch.object(service,'queue_sources',side_effect=expire):
            with self.assertRaises(HTTPException) as expired:self.command('discard',generation_id=gid)
        self.assertEqual(expired.exception.status_code,401)
        with self.db() as c:
            self.assertEqual(str(generations.building(c,DEFAULT)['id']),gid)
            self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
            self.assertTrue(generations.validate(c,generations.building(c,DEFAULT)))
        self.command('discard',generation_id=gid);self.drain()

    def test_publish_and_discard_serialize_without_orphaning_work(self):
        self.drain()
        for winner in ('publish','discard'):
            with self.subTest(winner=winner):
                gid=self.command('build',model_version='fixture-model-v1')['generation_id'];self.drain()
                old=self.head();entered=threading.Event();release=threading.Event();started=threading.Event();outcomes={};normal_db=self.db
                class Paused:
                    def __init__(inner):inner.base=normal_db()
                    def __enter__(inner):inner.base.__enter__();return inner
                    def __exit__(inner,*args):return inner.base.__exit__(*args)
                    def execute(inner,sql,args=None):
                        result=inner.base.execute(sql,args)
                        if threading.current_thread().name=='generation-winner' and sql.startswith('SELECT * FROM index_generations WHERE id='):
                            entered.set()
                            if not release.wait(5):raise RuntimeError('fixture deadline')
                        return result
                def run(action):
                    try:
                        if action!=winner:started.set()
                        service.control({'action':action,'generation_id':gid,'expected_active':old},self.scope)
                        outcomes[action]=200
                    except HTTPException as error:outcomes[action]=error.status_code
                loser='discard' if winner=='publish' else 'publish'
                with patch.object(service,'db',Paused):
                    first=threading.Thread(target=run,args=(winner,),name='generation-winner');second=threading.Thread(target=run,args=(loser,))
                    first.start()
                    try:
                        self.assertTrue(entered.wait(5));second.start();self.assertTrue(started.wait(5))
                    finally:
                        release.set();first.join(5)
                        if second.ident:second.join(5)
                    self.assertFalse(first.is_alive());self.assertFalse(second.is_alive())
                self.assertEqual(outcomes,{winner:200,loser:409 if winner=='publish' else 404})
                self.assertEqual(self.head(),gid if winner=='publish' else old)
                self.drain()
                with self.db() as c:
                    self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
                    self.assertTrue(read_service.generation_ready(c,[self.nid],'fixture-model-v1'))

    def test_discard_build_restores_active_work_after_staged_edit(self):
        self.drain()
        for model in ('fixture-model-v1','fixture-model-v2'):
            with self.subTest(model=model):
                active=self.head()
                with patch.object(worker,'embedding_version',return_value=model),patch.object(service,'embedding_version',return_value=model):
                    gid=self.command('build',model_version=model)['generation_id'];self.drain()
                    with self.db() as c:note=c.execute('SELECT * FROM notes WHERE id=%s',(self.nid,)).fetchone()
                    body=note['body']+'\r\nStaged edit'
                    store.save(note['title'],body,self.nid,note['rev'],scope=self.scope);self.drain()
                    with self.db() as c:self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
                    self.command('discard',generation_id=gid)
                self.assertEqual(self.head(),active)
                with self.db() as c:
                    queued=c.execute('SELECT wanted FROM jobs WHERE note_id=%s',(self.nid,)).fetchone()
                    self.assertIsNotNone(queued)
                    self.assertEqual(queued['wanted'],note['rev']+1)
                self.drain()  # No new canonical edit or manual retry.
                with self.db() as c:
                    current=c.execute('SELECT * FROM notes WHERE id=%s',(self.nid,)).fetchone()
                    self.assertEqual(current['body'],body)
                    self.assertEqual(current['indexed'],current['rev'])
                    self.assertTrue(read_service.generation_ready(c,[self.nid],'fixture-model-v1'))
                    self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())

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
        with self.db() as c:self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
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
