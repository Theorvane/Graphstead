"""Real SQL single-use adoption; canonical immutable S3 bytes use a fixture."""
import hashlib
import threading
import subprocess
import uuid
from psycopg import errors,OperationalError
from unittest.mock import patch
from fastapi import HTTPException
from app import artifact_adoption as adoption,artifact_service as artifacts,store
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import OWNER,DEFAULT
from test_artifacts import _ArtifactFixture


class Adoption(_ArtifactFixture):
    def test_actual_owned_backend_termination_before_commit_keeps_token_retryable(self):
        artifact=artifacts.publish(self.body(),self.scope);preview=adoption.preview(self.request(artifact),self.scope)
        normal=adoption.save
        def terminate_own_transaction(*args,**kwargs):
            normal(*args,**kwargs)
            # Only this test's private database connection, never another PID.
            kwargs['connection'].execute('SELECT pg_terminate_backend(pg_backend_pid())')
        with patch.object(adoption,'save',side_effect=terminate_own_transaction):
            with self.assertRaises(OperationalError):adoption.confirm(self.confirmation(preview),self.scope)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'],1)
            self.assertFalse(c.execute('SELECT 1 FROM artifact_adoptions WHERE consumed').fetchone())
        result=adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(adoption.confirm(self.confirmation(preview),self.scope),result)

    def test_append_and_bounded_io_do_not_bypass_existing_collaboration_fence(self):
        with self.db() as c:
            c.execute('''INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,checkpoint_hash,materialized_rev)
              VALUES(%s,%s,%s,1,%s,%s,1)''',(self.nid,DEFAULT,str(uuid.uuid4()),b'',hashlib.sha256(b'').hexdigest()))
        artifact=artifacts.publish(self.body(),self.scope)
        with self.assertRaises(HTTPException) as fenced:adoption.preview(self.request(artifact,'append'),self.scope)
        self.assertEqual(fenced.exception.status_code,409)
        with self.assertRaisesRegex(RuntimeError,'collaboration_required'):
            store.save('Synthetic','unconfirmed overwrite',self.nid,1,scope=self.scope,_bounded_io=True)

    def test_preview_survives_database_restart_and_concurrent_confirm_applies_once(self):
        artifact=artifacts.publish(self.body(),self.scope);preview=adoption.preview(self.request(artifact),self.scope)
        subprocess.run(['pg_ctl','-D',str(self.data),'-m','fast','-w','stop'],check=True,capture_output=True)
        self.start()
        barrier=threading.Barrier(2);results=[];failures=[]
        def run():
            try:barrier.wait(5);results.append(adoption.confirm(self.confirmation(preview),self.scope))
            except Exception as error:failures.append(type(error).__name__)
        threads=[threading.Thread(target=run) for _ in range(2)]
        for t in threads:t.start()
        for t in threads:t.join(5)
        self.assertFalse(any(t.is_alive() for t in threads));self.assertFalse(failures)
        self.assertEqual(results[0],results[1])
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'],2)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM artifact_adoptions WHERE consumed').fetchone()['n'],1)

    def test_session_expiry_during_canonical_apply_rolls_back_metadata_and_token(self):
        artifact=artifacts.publish(self.body(),self.scope);preview=adoption.preview(self.request(artifact),self.scope)
        normal=adoption.save
        def expire(*args,**kwargs):
            result=normal(*args,**kwargs)
            kwargs['connection'].execute("UPDATE sessions SET expires=clock_timestamp()-interval '1 microsecond' WHERE token='adoption-session'")
            return result
        with patch.object(adoption,'save',side_effect=expire):
            with self.assertRaises(HTTPException) as failure:adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(failure.exception.status_code,401)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'],1)
            self.assertFalse(c.execute('SELECT 1 FROM artifact_adoptions WHERE consumed').fetchone())

    def test_confirmation_failures_are_durably_rate_bounded(self):
        invalid={'token':'x'*32,'diff_sha256':'none','confirmation':adoption.PHRASE}
        for _ in range(30):
            with self.assertRaises(HTTPException) as missing:adoption.confirm(invalid,self.scope)
            self.assertEqual(missing.exception.status_code,404)
        with self.assertRaises(HTTPException) as limited:adoption.confirm(invalid,self.scope)
        self.assertEqual(limited.exception.status_code,429)
        with self.db() as c:self.assertEqual(c.execute('SELECT count(*) AS n FROM artifact_action_attempts').fetchone()['n'],30)

    def setUp(self):
        super().setUp()
        with self.db() as c:
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES('adoption-session','synthetic',clock_timestamp()+interval '1 hour',%s)",(OWNER,))
        self.scope=AccessScope(Principal(OWNER,DEFAULT),state={'auth_session':'adoption-session'})

    def request(self,artifact,operation='create'):
        return {'artifact_id':artifact['id'],'version':artifact['version'],'operation':operation,
                'target_id':self.nid if operation=='append' else None,'expected_revision':1 if operation=='append' else None,
                'title':'Adopted synthetic' if operation=='create' else None,'parent_id':None,'expected_parent_revision':None}

    def confirmation(self,preview):
        return {'token':preview['token'],'diff_sha256':preview['diff_sha256'],'confirmation':adoption.PHRASE}

    def test_create_and_append_require_diff_bound_token_and_replay_does_not_write(self):
        artifact=artifacts.publish(self.body(),self.scope)
        preview=adoption.preview(self.request(artifact,'append'),self.scope)
        with self.db() as c:before=c.execute('SELECT body FROM notes WHERE id=%s',(self.nid,)).fetchone()['body']
        self.assertTrue(preview['proposed']['body'].startswith(before))
        self.assertEqual(preview['proposed']['before_sha256'],hashlib.sha256(before.encode()).hexdigest())
        self.assertFalse(preview['human_presence_attested'])
        with self.assertRaises(ValueError):adoption.confirm(dict(self.confirmation(preview),confirmation=True),self.scope)
        with self.assertRaises(HTTPException):adoption.confirm(dict(self.confirmation(preview),diff_sha256='changed'),self.scope)
        count=len(self.objects);result=adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(result,{'id':self.nid,'revision':2})
        self.assertEqual(adoption.confirm(self.confirmation(preview),self.scope),result)
        self.assertEqual(len(self.objects),count+1)
        with self.db() as c:
            note=c.execute('SELECT body,rev FROM notes WHERE id=%s',(self.nid,)).fetchone()
            self.assertEqual(note['body'],preview['proposed']['body']);self.assertEqual(note['rev'],2)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s',(self.nid,)).fetchone()['wanted'],2)
        # Fresh explicit publication/preview after changed supporting source.
        artifact=artifacts.publish(self.body(aid=artifact['id'],expected=1),self.scope)
        preview=adoption.preview(self.request(artifact),self.scope)
        created=adoption.confirm(self.confirmation(preview),self.scope)
        self.assertNotEqual(created['id'],self.nid);self.assertEqual(created['revision'],1)

    def test_target_edit_policy_revocation_and_expired_token_require_new_preview(self):
        artifact=artifacts.publish(self.body(),self.scope)
        preview=adoption.preview(self.request(artifact,'append'),self.scope)
        with self.db() as c:note=c.execute('SELECT * FROM notes WHERE id=%s',(self.nid,)).fetchone()
        store.save(note['title'],note['body']+'user edit',self.nid,1,scope=self.scope)
        with self.assertRaises(HTTPException) as changed:adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(changed.exception.status_code,409)
        artifact=artifacts.publish(self.body(aid=artifact['id'],expected=1),self.scope)
        preview=adoption.preview(self.request(artifact),self.scope)
        with self.db() as c:c.execute("UPDATE artifact_adoptions SET expires=clock_timestamp()-interval '1 second'")
        with self.assertRaises(HTTPException) as expired:adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(expired.exception.status_code,409)
        with self.db() as c:c.execute("UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",(DEFAULT,OWNER))
        with self.assertRaises(HTTPException):adoption.confirm(self.confirmation(preview),self.scope)

    def test_wrong_session_and_sql_failure_do_not_consume_or_commit(self):
        artifact=artifacts.publish(self.body(),self.scope);preview=adoption.preview(self.request(artifact),self.scope)
        with self.db() as c:c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES('other-session','synthetic',clock_timestamp()+interval '1 hour',%s)",(OWNER,))
        other=AccessScope(self.scope.principal,state={'auth_session':'other-session'})
        with self.assertRaises(HTTPException) as wrong:adoption.confirm(self.confirmation(preview),other)
        self.assertEqual(wrong.exception.status_code,404)
        # New session creation changes policy epoch; renew via explicit publication/preview.
        artifact=artifacts.publish(self.body(aid=artifact['id'],expected=1),self.scope)
        preview=adoption.preview(self.request(artifact),self.scope)
        normal=adoption.save
        def fault(*args,**kwargs):
            normal(*args,**kwargs)
            kwargs['connection'].execute('SELECT 1/0')
        with patch.object(adoption,'save',side_effect=fault):
            with self.assertRaises(errors.DivisionByZero):adoption.confirm(self.confirmation(preview),self.scope)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'],1)
            self.assertFalse(c.execute('SELECT 1 FROM artifact_adoptions WHERE consumed').fetchone())
        result=adoption.confirm(self.confirmation(preview),self.scope)
        self.assertEqual(result['revision'],1)
