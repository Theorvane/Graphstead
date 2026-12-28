"""Tool authorization using the disposable PostgreSQL fixture."""
import asyncio
import os
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException

from app import agent_api as agent, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
import json
from app import agent_tools as tools, access
from fastapi import Request
from fastapi.testclient import TestClient
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


import unittest
from app import chat_store as store, chat_api as chat
from app import codex_bridge


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_REDIS')=='1','requires disposable authenticated Redis')
class ChatSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ,ORIGIN='https://example.invalid'):
            from app import main
        for mod in (agent,workspace_api,tools,chat,main):
            self.patches.enter_context(patch.object(mod,'db',self.db))
        self.patches.enter_context(patch.object(access,'db',lambda:self.db().connection))
        self.uid,self.wid=str(uuid4()),str(uuid4())
        self.identity=(self.uid,DEFAULT)
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'reader')",(self.uid,))
            c.execute("INSERT INTO workspaces VALUES(%s,'other')",(self.wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer'),(%s,%s,'editor')",
                      (DEFAULT,self.uid,self.wid,self.uid))
            c.execute("INSERT INTO user_agent_settings(user_id,base_url,model) VALUES(%s,'https://example.invalid','one'),(%s,'codex://desktop','one')",(self.uid,OWNER))
        self.patches.enter_context(patch.object(agent,'_discover_catalog',return_value=[dict(id='one',efforts=[])]))
        def current(request:Request):
            return {'csrf':'ok','scope':AccessScope(Principal(*self.identity),state=request.scope['state'])}
        self.patches.enter_context(patch.dict(main.app.dependency_overrides,{main.current:current}))
        self.client=TestClient(main.app,base_url=main.ORIGIN,headers={'origin':main.ORIGIN,'x-csrf':'ok'})
        self.addCleanup(self.client.close)
        self.base='/api/agent/sessions'
        self.ids=[]
        self.addCleanup(self.clean)

    def clean(self):
        for keys in self.ids:
            store.delete_session(*keys)

    def create(self):
        res=self.client.post(self.base,json={})
        self.assertEqual(res.status_code,201,res.text)
        sid=res.json()['id']
        self.ids.append((*self.identity,sid))
        return sid

    def ask(self,sid,rev,prompt,**kw):
        return self.client.post('/api/agent/run',json=dict(session_id=sid,expected_session_rev=rev,prompt=prompt,**kw))

    def test_crud(self):
        self.assertEqual(self.client.post(self.base,json={},headers={'x-csrf':'bad'}).status_code,403)
        sid=self.create()
        url=self.base+'/'+sid
        self.assertEqual(self.client.patch(url,json=dict(expected_rev=1,title='Renamed')).json()['title'],'Renamed')
        self.assertEqual(self.ask(sid,1,'x').status_code,409)
        for self.identity in [(OWNER,DEFAULT),(self.uid,self.wid)]:
            self.assertEqual(self.client.get(url).status_code,404)
            self.assertEqual(self.client.delete(url).status_code,404)
            self.assertEqual(self.ask(sid,2,'x').status_code,404)
        self.identity=(self.uid,DEFAULT)
        store.acquire_lease(*self.ids[0])
        self.assertEqual(self.ask(sid,2,'x').json()['detail'],'session_busy')
        self.assertEqual(self.client.delete(url).status_code,204)
        self.assertEqual(self.client.get(url).status_code,404)

    def test_limit(self):
        for _ in range(50):
            self.create()
        self.assertEqual(self.client.post(self.base,json={}).status_code,409)

    def test_trim_ttl(self):
        self.create()
        keys=self.ids[0]
        for i in range(102):
            store.append_pair(*keys,i+1,store.acquire_lease(*keys),scope='workspace',user_prompt=str(i),
                assistant_res=dict(answer='ok'),anchor_note_id=None,source_ids=[],config_id=None)
        meta,msgs,_=store.get_session(*keys)
        self.assertEqual((meta['msg_count'],len(msgs),msgs[0]['content']),(200,200,'2'))
        for key in [store._meta_key(*keys),store._msgs_key(*keys),store._sessions_key(*keys[:2])]:
            self.assertGreater(store._get_client().ttl(key),2591900)

    def test_delete_during_run(self):
        sid=self.create()
        async def delete(*args,**kw):
            store.delete_session(*self.ids[0])
            return {'text':'discard'}
        with patch.object(agent,'_completion_turn',side_effect=delete):
            self.assertEqual(self.ask(sid,1,'x').status_code,404)
        self.assertEqual(self.client.get(self.base+'/'+sid).status_code,404)

    def test_history(self):
        for uid in (self.uid,OWNER):
            self.identity=(uid,DEFAULT)
            sid=self.create()
            desktop=uid==OWNER
            with patch.object(codex_bridge if desktop else agent,'turn' if desktop else '_completion_turn',
                              return_value={'text':'previous-answer'}) as model:
                first=self.ask(sid,1,'previous-question')
                self.assertEqual(first.status_code,200,first.text)
                self.assertEqual(len(self.client.get(self.base+'/'+sid).json()['messages']),2)
                self.assertEqual(self.ask(sid,2,'follow-up').status_code,200)
                self.assertIn('previous-answer',str(model.call_args))
                self.assertIn('previous-question',str(model.call_args))
            with patch.object(agent,'_call_external_llm',return_value='chat') as plain:
                self.assertEqual(self.ask(sid,3,'hi',scope='chat').status_code,200)
                self.assertNotIn('previous-answer',str(plain.call_args))

    def revoke(self):
        sid=self.create()
        call=dict(tool_calls=[dict(call_id='abc',name='read_note',arguments=json.dumps(dict(note_id=self.nid)))],
                  assistant_message={'role':'assistant'})
        with patch.object(agent,'_completion_turn',side_effect=[call,dict(text='private-answer'),dict(text='derived-answer')]):
            self.assertEqual(self.ask(sid,1,'private-title').status_code,200)
            self.assertEqual(self.ask(sid,2,'derived-title').status_code,200)
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=true WHERE id=%s",(self.nid,))
        return sid

    def test_revocation(self):
        sid=self.revoke()
        detail=self.client.get(self.base+'/'+sid).json()
        self.assertTrue(all(m.get('unavailable') for m in detail['messages']))
        with patch.object(agent,'_completion_turn',return_value=dict(text='safe')) as model:
            self.assertEqual(self.ask(sid,3,'follow-up').status_code,200)
            self.assertNotIn('private-answer',str(model.call_args))
            self.assertNotIn('derived-answer',str(model.call_args))

    def test_list_redaction(self):
        self.revoke()
        title=self.client.get(self.base).json()['sessions'][0]['title']
        self.assertNotIn(title,('private-title','derived-title'))

    def test_first_title(self):
        sid=self.revoke()
        self.assertEqual(store.get_session(*self.ids[0])[0]['title'],'private-title')

    def test_provider_without_tools_keeps_history(self):
        sid=self.create()
        with patch.object(agent,'_completion_turn',side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent.read_service,'search_notes',return_value=[]), \
                patch.object(agent,'_call_external_llm',return_value='earlier-answer') as plain:
            self.assertEqual(self.ask(sid,1,'earlier-question').status_code,200)
            self.assertEqual(self.ask(sid,2,'follow-up').status_code,200)
            self.assertIn('earlier-answer',plain.call_args.args[2])
