"""Isolated PostgreSQL contention repro; no M2 stack, model or live system."""
import contextlib
import asyncio
import json
import secrets
import threading
import time
import unittest
import uuid
from unittest.mock import patch
from fastapi import HTTPException
from fastapi import FastAPI
from app import collaboration_transport as transport
from app import collaboration_store as collaboration, worker
from app.access import AccessScope
from app.domain.access import Principal
from app.domain.collaboration import SyncError
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK
import test_knowledge_sql as fixture


@unittest.skipUnless(fixture.os.getenv('GRAPHSTEAD_TEST_POSTGRES')=='1','isolated PostgreSQL fixture requires explicit opt-in')
class CollaborationContention(unittest.TestCase):
    @classmethod
    def setUpClass(cls):fixture.KnowledgeSQL.setUpClass()

    @classmethod
    def tearDownClass(cls):fixture.KnowledgeSQL.tearDownClass()

    def setUp(self):
        self.backend=fixture.KnowledgeSQL();self.backend.setUp()
        self.patches=contextlib.ExitStack()
        self.patches.enter_context(patch.object(collaboration,'db',self.backend.db))
        def transport_db():
            connection=self.backend.db();connection.close=connection.connection.close
            return connection
        self.patches.enter_context(patch.object(transport,'db',transport_db))
        self.codec=self.patches.enter_context(patch.object(collaboration,'run_codec',side_effect=AssertionError('unauthorized decode')))
        self.editor=self.session(str(uuid.uuid4()),'editor')
        self.owner=self.session(OWNER,'owner')

    def tearDown(self):self.patches.close();self.backend.tearDown()

    def session(self,uid,role):
        token=secrets.token_hex(32)
        with self.backend.db() as c:
            if uid!=OWNER:
                c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)',(uid,'synthetic-'+uid))
                c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(DEFAULT,uid,role))
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,clock_timestamp()+interval '1 hour',%s)",(token,'synthetic-csrf',uid))
        return AccessScope(Principal(uid,DEFAULT),state={'auth_session':token})

    @contextlib.contextmanager
    def shared_holder(self):
        ready=threading.Event();release=threading.Event();errors=[]
        project=worker.project_chunks
        def delayed_projection(*args):
            ready.set()
            if not release.wait(10):raise AssertionError('holder deadline')
            return project(*args)
        def hold():
            try:
                worker.tick()
            except BaseException as error:errors.append(type(error).__name__)
        self.backend.due()
        with patch.object(worker,'project_chunks',side_effect=delayed_projection):
            thread=threading.Thread(target=hold);thread.start()
            try:
                self.assertTrue(ready.wait(5));yield
            finally:
                release.set();thread.join(5);self.assertFalse(thread.is_alive());self.assertFalse(errors)

    def unchanged(self):
        with self.backend.db() as c:
            self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s',(self.backend.nid,)).fetchone()['rev'],1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM collaboration_documents').fetchone()['n'],0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM versions').fetchone()['n'],1)
        self.codec.assert_not_called();self.assertEqual(len(self.backend.objects),1)

    def test_editor_denial_does_not_wait_for_mutation_policy_lock(self):
        with self.shared_holder():
            started=time.monotonic()
            with self.assertRaises(HTTPException) as denied:collaboration.enable(self.editor,self.backend.nid,1)
            self.assertEqual(denied.exception.status_code,403)
            self.assertLess(time.monotonic()-started,1)
        self.unchanged()

    def test_owner_busy_is_bounded_sanitized_and_never_acknowledged(self):
        with self.shared_holder():
            started=time.monotonic()
            with self.assertRaises(SyncError) as busy:collaboration.enable(self.owner,self.backend.nid,1)
            self.assertEqual(busy.exception.code,'storage_unavailable')
            self.assertLess(time.monotonic()-started,6)
        self.unchanged()

    def test_read_capability_remains_available_during_indexing(self):
        with self.shared_holder():
            self.assertEqual(collaboration.capability(self.owner,self.backend.nid),{'mode':'http'})
        self.unchanged()

    def test_preflight_is_not_a_grant_after_role_change(self):
        preflight=collaboration.owner_preflight
        def revoked(scope,nid):
            preflight(scope,nid)
            with self.backend.db() as c:
                other=str(uuid.uuid4())
                c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)',(other,'second-owner'))
                c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')",(DEFAULT,other))
                c.execute("UPDATE workspace_members SET role='editor' WHERE workspace_id=%s AND user_id=%s",(DEFAULT,OWNER))
        with patch.object(collaboration,'owner_preflight',side_effect=revoked):
            with self.assertRaises(HTTPException) as denied:collaboration.enable(self.owner,self.backend.nid,1)
        self.assertEqual(denied.exception.status_code,403);self.unchanged()

    def test_preflight_is_not_a_grant_after_session_revocation(self):
        preflight=collaboration.owner_preflight
        def revoked(scope,nid):
            preflight(scope,nid)
            with self.backend.db() as c:c.execute('DELETE FROM sessions WHERE token=%s',(scope.state['auth_session'],))
        with patch.object(collaboration,'owner_preflight',side_effect=revoked):
            with self.assertRaises(HTTPException) as denied:collaboration.enable(self.owner,self.backend.nid,1)
        self.assertEqual(denied.exception.status_code,401);self.unchanged()

    def test_actual_statement_deadline_is_sanitized_without_success(self):
        backend=self.backend
        class Delayed:
            def __init__(inner):inner.base=backend.db();inner.delayed=False
            def __enter__(inner):inner.base.__enter__();return inner
            def __exit__(inner,*args):return inner.base.__exit__(*args)
            def execute(inner,sql,args=None):
                if not inner.delayed:
                    inner.delayed=True;inner.base.execute("SET LOCAL statement_timeout='20ms'")
                    inner.base.execute('SELECT pg_sleep(1)')
                return inner.base.execute(sql,args)
        with patch.object(collaboration,'db',Delayed):
            with self.assertRaises(SyncError) as busy:collaboration.enable(self.owner,self.backend.nid,1)
        self.assertEqual(busy.exception.code,'storage_unavailable');self.unchanged()

    def endpoint(self):
        app=FastAPI();transport.install(app,'https://synthetic.invalid',lambda:None,lambda:None)
        return next(route.endpoint for route in app.routes if getattr(route,'path',None)=='/api/collaboration/{workspace_id}/{note_id}/ws')

    def test_mock_asgi_origin_denial_never_waits_for_database(self):
        class Socket:
            headers={'origin':'https://foreign.invalid','host':'synthetic.invalid','sec-websocket-protocol':'graphstead-source-v1'}
            query_params={};scope={'subprotocols':['graphstead-source-v1']}
            async def close(inner,code):inner.code=code
            async def accept(inner,**kwargs):raise AssertionError('unauthorized accept')
        socket=Socket()
        with self.shared_holder(),patch.object(transport,'enabled',return_value=True),patch.object(transport,'session_scope',side_effect=AssertionError('auth DB before origin denial')):
            started=time.monotonic();asyncio.run(self.endpoint()(socket,DEFAULT,self.backend.nid))
            self.assertLess(time.monotonic()-started,1)
        self.assertEqual(socket.code,1008);self.unchanged()

    def test_mock_asgi_storage_busy_closes_without_source_and_releases_lease(self):
        class Socket:
            headers={'origin':'https://synthetic.invalid','host':'synthetic.invalid','sec-websocket-protocol':'graphstead-source-v1'}
            cookies={'__Host-wiki':'synthetic-cookie'};query_params={};scope={'subprotocols':['graphstead-source-v1']}
            def __init__(inner):inner.frames=[]
            async def accept(inner,**kwargs):pass
            async def receive(inner):return {'type':'websocket.receive','text':json.dumps({'type':'hello','protocol':1,'epoch':str(uuid.uuid4()),'csrf':'synthetic-csrf'})}
            async def send(inner,message):inner.frames.append(json.loads(message['text']))
            async def close(inner,code):inner.code=code
        socket=Socket();before=transport.pending_connections
        with patch.object(transport,'enabled',return_value=True),patch.object(transport,'session_scope',return_value=self.owner) as grant,patch.object(collaboration,'reserve',side_effect=SyncError('storage_unavailable')) as reserve,patch.object(collaboration,'release') as release:
            asyncio.run(self.endpoint()(socket,DEFAULT,self.backend.nid))
            grant.assert_called_once();reserve.assert_called_once()
        self.assertEqual(socket.frames,[{'type':'error','code':'storage_unavailable'}]);self.assertEqual(socket.code,1008)
        self.assertEqual(transport.pending_connections,before);release.assert_called_once();self.unchanged()
