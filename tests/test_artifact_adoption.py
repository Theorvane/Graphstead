"""Real PostgreSQL disclosure regressions: adoption is unconditionally deferred.

HTTP uses production main/routes/middleware without lifespan or real S3/TLS.
Only static-directory validation is bypassed; no static/frontend path is tested.
"""
import asyncio
import concurrent.futures
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import threading
import uuid
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from fastapi.staticfiles import StaticFiles
from psycopg.types.json import Jsonb

from app import artifact_adoption as adoption,artifact_service as artifacts,store,access,owner_setup
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import OWNER,DEFAULT
from test_artifacts import _ArtifactFixture


class DeferredAdoption(_ArtifactFixture):
    def setUp(self):
        super().setUp()
        self.editor=str(uuid.uuid4());self.viewer=str(uuid.uuid4())
        self.raw_cookie='synthetic-issued-cookie';self.session_hash=hashlib.sha256(self.raw_cookie.encode()).hexdigest()
        with self.db() as c:
            for uid,role in ((self.editor,'editor'),(self.viewer,'viewer')):
                c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)',(uid,'synthetic-'+uid))
                c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(DEFAULT,uid,role))
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,'synthetic-csrf',clock_timestamp()+interval '1 hour',%s)",
                      (self.session_hash,self.editor))
        self.actor=AccessScope(Principal(self.editor,DEFAULT),state={'auth_session':self.session_hash})
        self.audience=AccessScope(Principal(self.viewer,DEFAULT))

    def scenario(self,kind):
        target=store.save('Broad target','\ufeff# Existing\r\nUntouched [[wiki]]',scope=self.scope)
        parent=store.save('Broad parent','Parent',scope=self.scope)
        sources=[self.provenance()]
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s',(self.nid,))
            if kind=='group':
                gid=str(uuid.uuid4())
                c.execute('INSERT INTO workspace_groups VALUES(%s,%s,%s)',(gid,DEFAULT,'Private group'))
                c.execute('INSERT INTO group_members VALUES(%s,%s,%s)',(DEFAULT,gid,self.editor))
                c.execute("INSERT INTO note_grants VALUES(%s,'group',%s)",(self.nid,gid))
            else:c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)",(self.nid,self.editor))
        if kind=='mixed':
            peer=store.save('Second restricted source','Other supporting text',scope=self.scope)
            with self.db() as c:
                gid=str(uuid.uuid4())
                c.execute('INSERT INTO workspace_groups VALUES(%s,%s,%s)',(gid,DEFAULT,'Broader group'))
                for uid in (self.editor,self.viewer):c.execute('INSERT INTO group_members VALUES(%s,%s,%s)',(DEFAULT,gid,uid))
                c.execute('UPDATE notes SET restricted=true WHERE id=%s',(peer,))
                c.execute("INSERT INTO note_grants VALUES(%s,'group',%s)",(peer,gid))
                c.execute('UPDATE notes SET restricted=true WHERE id=%s',(target,))
                for uid in (self.editor,self.viewer):c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)",(target,uid))
            sources.append(self.provenance(peer))
        root=artifacts.publish(self.body(sources=sources),self.scope)
        middle=artifacts.publish(self.body(sources=[],deps=[{'artifact_id':root['id'],'version':1}]),self.scope)
        artifact=artifacts.publish(self.body(sources=[],deps=[{'artifact_id':middle['id'],'version':1}]),self.scope)
        self.assertEqual(artifacts.read(artifact['id'],self.actor)['id'],artifact['id'])
        with self.assertRaises(HTTPException):artifacts.read(artifact['id'],self.audience)
        self.assertIn(target,self.actor.ids(action='write'));self.assertIn(target,self.audience.ids())
        self.assertNotIn(self.nid,self.audience.ids())
        create={'artifact_id':artifact['id'],'version':1,'operation':'create','target_id':None,'expected_revision':None,
                'title':'Would disclose restricted text','parent_id':parent if kind=='group' else None,
                'expected_parent_revision':1 if kind=='group' else None}
        append=dict(create,operation='append',target_id=target,expected_revision=1,title=None,parent_id=None,expected_parent_revision=None)
        return artifact,create,append,target

    def legacy_intent(self,artifact,request,consumed=False):
        # Persist the former protocol's opaque intent, including a valid bound
        # session/epoch and unexpired token. New code must not read or use it.
        token='previously-issued-'+uuid.uuid4().hex;token_hash=hashlib.sha256(token.encode()).hexdigest()
        intent={'request':request,'proposal':{'body':artifact['payload']['markdown'],'title':'Legacy proposal','diff':'legacy'},
                'source_closure_sha256':artifacts.digest(artifact['sources'])}
        with self.db() as c:
            c.execute('''INSERT INTO artifact_adoptions(token_sha256,workspace_id,user_id,session_sha256,artifact_id,version,
              observed_epoch,intent,diff_sha256,expires,consumed,result) VALUES(%s,%s,%s,%s,%s,1,
              (SELECT version FROM access_version WHERE id=1),%s,'legacy-diff',clock_timestamp()+interval '1 hour',%s,%s)''',
              (token_hash,DEFAULT,self.editor,self.session_hash,artifact['id'],Jsonb(intent),consumed,
               Jsonb({'id':request['target_id'],'revision':1}) if consumed else None))
        return {'token':token,'diff_sha256':'legacy-diff','confirmation':'adopt the reviewed diff'}

    def snapshot(self):
        with self.db() as c:
            rows={name:c.execute('SELECT * FROM '+name+' ORDER BY 1,2').fetchall() for name in
                  ('notes','versions','jobs','artifact_adoptions','artifact_action_attempts')}
        return rows,dict(self.objects)

    def denied(self,function,body):
        with self.assertRaises(HTTPException) as failure:function(body,self.actor)
        self.assertEqual((failure.exception.status_code,failure.exception.detail),(404,'Adoption unavailable'))

    def test_restricted_transitive_source_cannot_create_or_append_directly(self):
        artifact,create,append,_=self.scenario('user');legacy=self.legacy_intent(artifact,append)
        before=self.snapshot()
        for flag in ('0','1'):
            with patch.dict(os.environ,{'DERIVED_ARTIFACTS_ENABLED':flag}),patch.object(store,'save',side_effect=AssertionError('canonical writer reached')):
                for body in (create,append,None):self.denied(adoption.preview,body)
                for body in (legacy,{'confirmation':True},None):self.denied(adoption.confirm,body)
        self.assertEqual(self.snapshot(),before)

    def test_group_source_broader_parent_and_mixed_target_never_adopt(self):
        # Fresh schema per test method; each scenario keeps its own real ACLs.
        for kind in ('group','mixed'):
            with self.subTest(kind=kind):
                artifact,create,append,_=self.scenario(kind);legacy=self.legacy_intent(artifact,append)
                before=self.snapshot()
                self.denied(adoption.preview,create);self.denied(adoption.preview,append);self.denied(adoption.confirm,legacy)
                self.assertEqual(self.snapshot(),before)

    def test_previous_consumed_or_pending_intents_and_concurrent_calls_cannot_write(self):
        artifact,create,append,_=self.scenario('mixed')
        pending=self.legacy_intent(artifact,append);consumed=self.legacy_intent(artifact,append,True)
        before=self.snapshot();barrier=threading.Barrier(8)
        def run(index):
            barrier.wait(5)
            function,body=(adoption.preview,create) if index%3==0 else (adoption.confirm,pending if index%2 else consumed)
            try:function(body,self.actor)
            except HTTPException as error:return error.status_code,error.detail
            return 'unexpected-success'
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:results=list(pool.map(run,range(8)))
        self.assertEqual(results,[(404,'Adoption unavailable')]*8)
        self.assertEqual(self.snapshot(),before)

    def http_app(self):
        # Execute the production composition module under a separate test name;
        # no lifespan/init, network or alternate API/auth handlers are installed.
        name='app._deferred_adoption_http_fixture'
        spec=importlib.util.spec_from_file_location(name,Path(store.__file__).parent/'main.py')
        module=importlib.util.module_from_spec(spec)
        class NoStaticDirectoryCheck(StaticFiles):
            def __init__(self,*args,**kwargs):kwargs['check_dir']=False;super().__init__(*args,**kwargs)
        with patch.dict(os.environ,{'ORIGIN':'https://fixture.invalid'}),patch.object(owner_setup,'environment_hash',return_value=None),patch('fastapi.staticfiles.StaticFiles',NoStaticDirectoryCheck):
            sys.modules[name]=module
            try:spec.loader.exec_module(module)
            finally:sys.modules.pop(name,None)
        self.patches.enter_context(patch.object(module,'db',self.db))
        self.patches.enter_context(patch.object(access,'db',side_effect=lambda:self.db().connection))
        return module.app

    def http_denial(self,kind):
        artifact,create,append,_=self.scenario(kind);legacy=self.legacy_intent(artifact,append)
        consumed=self.legacy_intent(artifact,append,True)
        app=self.http_app();before=self.snapshot()
        async def requests():
            transport=httpx.ASGITransport(app=app)
            headers={'Origin':'https://fixture.invalid','Cookie':'__Host-wiki='+self.raw_cookie,'X-CSRF':'synthetic-csrf'}
            async with httpx.AsyncClient(transport=transport,base_url='https://fixture.invalid',headers=headers) as client:
                for flag in ('0','1'):
                    with patch.dict(os.environ,{'DERIVED_ARTIFACTS_ENABLED':flag}):
                        calls=[client.post('/api/knowledge/adoptions/preview',json=body) for body in (create,append)]
                        calls += [client.post('/api/knowledge/adoptions/confirm',json=body) for body in (legacy,consumed,legacy,consumed)]
                        responses=await asyncio.gather(*calls)
                        for response in responses:
                            self.assertEqual(response.status_code,404)
                            self.assertEqual(response.json(),{'detail':'Adoption unavailable'})
                            self.assertEqual(response.headers['cache-control'],'no-store')
                            self.assertNotIn('token',response.json())
                with patch.dict(os.environ,{'DERIVED_ARTIFACTS_ENABLED':'1'}):
                    response=await client.get('/api/knowledge/artifacts/'+artifact['id'])
                    self.assertEqual(response.status_code,200)  # Publication/read remain live.
        asyncio.run(requests())
        self.assertEqual(self.snapshot(),before)

    def test_http_restricted_transitive_source_denied_for_both_flags(self):
        self.http_denial('user')

    def test_http_group_source_broader_parent_denied_for_both_flags(self):
        self.http_denial('group')

    def test_http_mixed_source_broader_target_denied_for_both_flags(self):
        self.http_denial('mixed')
