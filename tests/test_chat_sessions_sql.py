"""Tool authorization using the disposable PostgreSQL fixture."""
import asyncio
import os
import time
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
from app import chat_store as store, chat_api as chat, chat_outbox
from app import codex_bridge


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_REDIS')=='1','requires disposable authenticated Redis')
class ChatSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ,ORIGIN='https://example.invalid'):
            from app import main
        self.patches.enter_context(patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()))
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

    def commit_row(self,sid):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM chat_turn_commits WHERE session_id=%s ORDER BY created_at DESC LIMIT 1',
                (sid,),
            ).fetchone()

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

    def _revoke_title_source(self):
        def revoke(*args, **kwargs):
            with self.db() as c:
                c.execute("UPDATE notes SET restricted=true WHERE id=%s", (self.nid,))
        return revoke

    def test_title_source_revocation_rejects_buffered_run(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'first-answer'}):
            first = self.ask(sid, 1, 'CONFIDENTIAL-title', scope='note', note_id=self.nid)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertIn(self.nid, store.get_session_meta(*self.identity, sid)[1])
        with patch.object(chat, '_cleanup_best_effort', side_effect=self._revoke_title_source()), \
                patch.object(agent, '_call_external_llm', return_value='second-safe'):
            res = self.ask(sid, 2, 'independent', scope='chat', turn_id=str(uuid4()))
        self.assertIn(res.status_code, (403, 409), res.text)
        self.assertNotIn('CONFIDENTIAL-title', res.text)
        self.assertNotIn('CONFIDENTIAL-title', self.client.get(self.base + '/' + sid).text)

    def test_title_source_revocation_rejects_buffered_recover(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'first-answer'}):
            first = self.ask(sid, 1, 'CONFIDENTIAL-title', scope='note', note_id=self.nid)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertIn(self.nid, store.get_session_meta(*self.identity, sid)[1])
        turn_id = str(uuid4())
        with patch.object(agent, '_call_external_llm', return_value='separate'), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 2, 'independent', scope='chat', turn_id=turn_id)
        self.assertEqual(failed.status_code, 503, failed.text)
        with patch.object(chat, '_cleanup_best_effort', side_effect=self._revoke_title_source()):
            res = self.client.post(
                self.base + '/' + sid + '/recover',
                json={'turn_id': turn_id, 'expected_session_rev': 2},
            )
        self.assertIn(res.status_code, (403, 409), res.text)
        self.assertNotIn('CONFIDENTIAL-title', res.text)
        self.assertNotIn('CONFIDENTIAL-title', self.client.get(self.base + '/' + sid).text)

    def test_cleanup_does_not_erase_other_principals_pending_payload(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'pending question')
        self.assertEqual(failed.status_code, 503, failed.text)
        pending_row = self.commit_row(sid)
        self.assertEqual(pending_row['status'], 'pending_projection')
        self.assertTrue(pending_row['payload'])
        store._get_client().delete(store._meta_key(*self.identity, sid))
        self.identity = (OWNER, DEFAULT)
        self.create()
        row = self.commit_row(sid)
        self.assertEqual(row['status'], 'pending_projection')
        self.assertTrue(row['payload'])

    def test_cleanup_preserves_fresh_pending_turn_in_session_with_projected_history(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'first'}):
            first = self.ask(sid, 1, 'first question')
        self.assertEqual(first.status_code, 200, first.text)
        with patch.object(agent, '_completion_turn', return_value={'text': 'second'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 2, 'second question', turn_id=str(uuid4()))
        self.assertEqual(failed.status_code, 503, failed.text)
        with self.db() as c:
            before = c.execute(
                'SELECT status, payload FROM chat_turn_commits WHERE session_id=%s ORDER BY expected_rev',
                (sid,),
            ).fetchall()
        self.assertEqual([row['status'] for row in before], ['projected', 'pending_projection'])
        self.assertTrue(before[1]['payload'])
        store._get_client().delete(store._meta_key(*self.identity, sid))
        self.create()
        with self.db() as c:
            after = c.execute(
                'SELECT status, payload FROM chat_turn_commits WHERE session_id=%s ORDER BY expected_rev',
                (sid,),
            ).fetchall()
        self.assertEqual(after[1]['status'], 'pending_projection')
        self.assertEqual(after[1]['payload'], before[1]['payload'])

    def test_delete_with_missing_metadata_removes_redis_messages(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 200)
        keys = (*self.identity, sid)
        redis = store._get_client()
        self.assertTrue(redis.exists(store._msgs_key(*keys)))
        redis.delete(store._meta_key(*keys))
        res = self.client.delete(self.base + '/' + sid)
        self.assertIn(res.status_code, (204, 404), res.text)
        self.assertFalse(redis.exists(store._msgs_key(*keys)))
        with self.db() as c:
            marker = c.execute(
                'SELECT redis_cleaned_at FROM chat_session_deletions WHERE session_id=%s',
                (sid,),
            ).fetchone()
        self.assertIsNotNone(marker['redis_cleaned_at'])

    def test_marker_retry_deletes_messages_when_metadata_missing(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 200)
        uid, wid = self.identity
        keys = (uid, wid, sid)
        redis = store._get_client()
        redis.delete(store._meta_key(*keys))
        with self.db() as c:
            chat_outbox.mark_deleted(c, *keys)
        self.assertTrue(redis.exists(store._msgs_key(*keys)))
        chat._cleanup_best_effort(uid, wid, time.monotonic() + 5.0)
        self.assertFalse(redis.exists(store._msgs_key(*keys)))
        with self.db() as c:
            marker = c.execute(
                'SELECT redis_cleaned_at FROM chat_session_deletions WHERE session_id=%s',
                (sid,),
            ).fetchone()
        self.assertIsNotNone(marker['redis_cleaned_at'])

    def test_cleanup_deadline_does_not_fail_settled_turn(self):
        sid = self.create()
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,request_hash,payload,status,settled_at)
                   SELECT gen_random_uuid(),%s,%s,gen_random_uuid(),1,2,
                     clock_timestamp(),NULL,NULL,'legacy',clock_timestamp()
                   FROM generate_series(1,16)""",
                self.identity,
            )
        def slow(*args, **kwargs):
            time.sleep(0.76)
            raise store.ChatStoreError('chat_unavailable')
        start = time.monotonic()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'session_exists', side_effect=slow):
            res = self.ask(sid, 1, 'question')
        elapsed = time.monotonic() - start
        self.assertEqual(res.status_code, 200, res.text)
        self.assertLess(elapsed, 11.0)
        self.assertEqual(self.commit_row(sid)['status'], 'projected')

    def test_cleanup_progresses_past_cleaned_deletion_markers(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 503)
        uid, wid = self.identity
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_session_deletions(
                     user_id,workspace_id,session_id,deleted_at,redis_cleaned_at)
                   SELECT %s,%s,gen_random_uuid(),clock_timestamp()-interval '1 day',
                     clock_timestamp()-interval '1 day'
                   FROM generate_series(1,16)""",
                (uid, wid),
            )
        with patch.object(store, 'delete_session', side_effect=store.ChatStoreError('chat_unavailable')):
            self.assertEqual(self.client.delete(self.base + '/' + sid).status_code, 503)
        chat._cleanup_best_effort(uid, wid, time.monotonic() + 5.0)
        self.assertFalse(store.session_exists(uid, wid, sid))
        with self.db() as c:
            cleaned = c.execute(
                """SELECT count(*) AS n FROM chat_session_deletions
                   WHERE user_id=%s AND workspace_id=%s AND redis_cleaned_at IS NOT NULL""",
                (uid, wid),
            ).fetchone()['n']
        self.assertEqual(cleaned, 17)

    def test_patch_corrupt_pending_payload_returns_503_and_releases_lease(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 503)
        with self.db() as c:
            c.execute(
                "UPDATE chat_turn_commits SET payload=%s::bytea WHERE session_id=%s",
                (b'bad', sid),
            )
        res = self.client.patch(self.base + '/' + sid, json={'expected_rev': 1, 'title': 'Renamed'})
        self.assertEqual(res.status_code, 503, res.text)
        self.assertEqual(res.json().get('detail'), 'chat_unavailable')
        uid, wid = self.identity
        self.assertFalse(store._get_client().exists(store._lease_key(uid, wid, sid)))
