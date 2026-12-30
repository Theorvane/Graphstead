"""Tool authorization using the disposable PostgreSQL fixture."""
import asyncio
import contextlib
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
            uid_pid = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'custom','Custom 1','https://example.invalid') RETURNING provider_id",
                (self.uid,),
            ).fetchone()['provider_id']
            owner_pid = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'codex','ChatGPT','codex://desktop') RETURNING provider_id",
                (OWNER,),
            ).fetchone()['provider_id']
            c.execute(
                "INSERT INTO user_agent_settings(user_id,base_url,model,provider_id) "
                "VALUES(%s,'https://example.invalid','one',%s),(%s,'codex://desktop','one',%s)",
                (self.uid, uid_pid, OWNER, owner_pid),
            )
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

    def test_chat_health_reports_outbox_key_readiness_without_secrets(self):
        res = self.client.get('/api/health/chat')
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json(), {'ready': True})
        with patch.dict(os.environ, {'CHAT_OUTBOX_KEY': 'invalid-key'}):
            res = self.client.get('/api/health/chat')
        self.assertEqual(res.status_code, 503, res.text)
        self.assertEqual(res.json(), {'ready': False})
        self.assertNotIn(os.environ.get('CHAT_OUTBOX_KEY', ''), res.text)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('CHAT_OUTBOX_KEY', None)
            res = self.client.get('/api/health/chat')
        self.assertEqual(res.status_code, 503, res.text)
        self.assertEqual(res.json(), {'ready': False})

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
        calls = []

        def slow(*args, **kwargs):
            calls.append(args)
            time.sleep(0.76)
            raise store.ChatStoreError('chat_unavailable')
        start = time.monotonic()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'existing_session_ids', side_effect=slow):
            res = self.ask(sid, 1, 'question')
        elapsed = time.monotonic() - start
        self.assertEqual(res.status_code, 200, res.text)
        self.assertLess(elapsed, 11.0)
        self.assertEqual(self.commit_row(sid)['status'], 'projected')
        self.assertGreaterEqual(len(calls), 1)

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

    def discard(self, sid, turn_id, rev):
        return self.client.post(
            self.base + '/' + sid + '/pending/discard?lang=en',
            json={'turn_id': turn_id, 'expected_session_rev': rev},
        )

    def test_pending_discard_after_settings_change_frees_rev_without_replay(self):
        sid = self.create()
        turn_id = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'rejected question', turn_id=turn_id)
        self.assertEqual(failed.status_code, 503, failed.text)
        row = self.commit_row(sid)
        self.assertEqual(row['status'], 'pending_projection')
        with self.db() as c:
            c.execute("UPDATE user_agent_settings SET config_id=gen_random_uuid() WHERE user_id=%s", (self.uid,))
        with patch.object(agent, '_completion_turn', return_value={'text': 'must not run'}):
            self.assertEqual(
                self.client.post(
                    self.base + '/' + sid + '/recover',
                    json={'turn_id': turn_id, 'expected_session_rev': 1},
                ).status_code,
                409,
            )
            self.assertEqual(self.ask(sid, 1, 'another question').status_code, 409)
            self.assertEqual(
                self.client.patch(
                    self.base + '/' + sid, json={'expected_rev': 1, 'title': 'Renamed'}
                ).status_code,
                409,
            )
        res = self.discard(sid, turn_id, 1)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'discarded')
        retired = self.commit_row(sid)
        self.assertEqual(retired['status'], 'deleted')
        self.assertIsNone(retired['payload'])
        self.assertIsNotNone(retired['settled_at'])
        new_turn_id = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'fresh answer'}):
            ok = self.ask(sid, 1, 'fresh question', turn_id=new_turn_id)
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(ok.json()['turn_id'], new_turn_id)
        detail = self.client.get(self.base + '/' + sid + '?lang=en').json()
        self.assertEqual(
            [m['content'] for m in detail['messages']], ['fresh question', 'fresh answer']
        )
        replay = self.ask(sid, 2, 'rejected question', turn_id=turn_id)
        self.assertEqual(replay.status_code, 404, replay.text)
        patched = self.client.patch(
            self.base + '/' + sid, json={'expected_rev': 2, 'title': 'Renamed'}
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        self.assertEqual(patched.json()['title'], 'Renamed')

    def test_detail_exposes_pending_turn_for_fresh_client_and_discards(self):
        sid = self.create()
        turn_id = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'SECRET pending prompt', turn_id=turn_id)
        self.assertEqual(failed.status_code, 503, failed.text)
        with self.db() as c:
            c.execute("UPDATE user_agent_settings SET config_id=gen_random_uuid() WHERE user_id=%s", (self.uid,))
        detail = self.client.get(self.base + '/' + sid + '?lang=en')
        self.assertEqual(detail.status_code, 200, detail.text)
        body = detail.json()
        self.assertEqual(
            body['pending_turn'],
            {'turn_id': turn_id, 'expected_session_rev': 1, 'status': 'pending_projection'},
        )
        self.assertEqual(set(body['pending_turn'].keys()), {'turn_id', 'expected_session_rev', 'status'})
        self.assertNotIn('SECRET pending prompt', detail.text)
        self.assertNotIn('answer', [m['content'] for m in body['messages']])
        pending = body['pending_turn']
        res = self.discard(sid, pending['turn_id'], pending['expected_session_rev'])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'discarded')
        self.assertIsNone(self.client.get(self.base + '/' + sid).json()['pending_turn'])
        with patch.object(agent, '_completion_turn', return_value={'text': 'fresh answer'}):
            ok = self.ask(sid, 1, 'fresh question')
        self.assertEqual(ok.status_code, 200, ok.text)
        patched = self.client.patch(self.base + '/' + sid, json={'expected_rev': 2, 'title': 'Renamed'})
        self.assertEqual(patched.status_code, 200, patched.text)

    def test_detail_exposes_stranded_legacy_pending_turn_for_fresh_client(self):
        sid = self.create()
        legacy_tid = str(uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp(),'legacy',clock_timestamp())""",
                (legacy_tid, *self.identity, sid),
            )
        body = self.client.get(self.base + '/' + sid + '?lang=en').json()
        self.assertEqual(
            body['pending_turn'],
            {'turn_id': legacy_tid, 'expected_session_rev': 1, 'status': 'legacy'},
        )
        pending = body['pending_turn']
        res = self.discard(sid, pending['turn_id'], pending['expected_session_rev'])
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'discarded')
        with patch.object(agent, '_completion_turn', return_value={'text': 'new answer'}):
            ok = self.ask(sid, 1, 'new question')
        self.assertEqual(ok.status_code, 200, ok.text)
        patched = self.client.patch(self.base + '/' + sid, json={'expected_rev': 2, 'title': 'Renamed'})
        self.assertEqual(patched.status_code, 200, patched.text)

    def test_pending_discard_no_commit_for_live_session_without_sql_row(self):
        sid = self.create()
        turn_id = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'never committed'}), \
                patch.object(store, 'stage_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'precommit question', turn_id=turn_id)
        self.assertEqual(failed.status_code, 503, failed.text)
        with self.db() as c:
            self.assertIsNone(
                c.execute('SELECT 1 FROM chat_turn_commits WHERE session_id=%s', (sid,)).fetchone()
            )
        self.assertIsNone(self.client.get(self.base + '/' + sid).json()['pending_turn'])
        res = self.discard(sid, turn_id, 1)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'no_commit')
        again = self.discard(sid, turn_id, 1)
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()['outcome'], 'no_commit')

        occupied_sid = self.create()
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp(),'legacy',clock_timestamp())""",
                (str(uuid4()), *self.identity, occupied_sid),
            )
        stale = self.discard(occupied_sid, str(uuid4()), 1)
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(stale.json()['detail'], 'session_stale')

        advanced_sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(advanced_sid, 1, 'question').status_code, 200)
        advanced = self.discard(advanced_sid, str(uuid4()), 1)
        self.assertEqual(advanced.status_code, 409, advanced.text)
        self.assertEqual(advanced.json()['detail'], 'session_stale')

        missing = self.discard(str(uuid4()), str(uuid4()), 1)
        self.assertEqual(missing.status_code, 404, missing.text)

    def test_discard_newer_id_rejected_while_lost_ack_pending_blocks(self):
        sid = self.create()
        turn_a = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'applied answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'applied question', turn_id=turn_a)
        self.assertEqual(failed.status_code, 503, failed.text)
        with patch.object(chat_outbox, 'settle', return_value=False):
            self.assertEqual(
                self.client.post(
                    self.base + '/' + sid + '/recover',
                    json={'turn_id': turn_a, 'expected_session_rev': 1},
                ).status_code,
                503,
            )
        self.assertEqual(store.get_session_meta(*self.identity, sid)[0]['rev'], 2)
        before = self.commit_row(sid)
        self.assertEqual(before['status'], 'pending_projection')
        self.assertIsNotNone(before['payload'])
        with self.db() as c:
            c.execute("UPDATE user_agent_settings SET config_id=gen_random_uuid() WHERE user_id=%s", (self.uid,))
        turn_b = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'must not run'}):
            self.assertEqual(self.ask(sid, 2, 'replacement', turn_id=turn_b).status_code, 409)
        res = self.discard(sid, turn_b, 2)
        self.assertEqual(res.status_code, 409, res.text)
        self.assertEqual(res.json()['detail'], 'session_stale')
        after = self.commit_row(sid)
        self.assertEqual(str(after['turn_id']), turn_a)
        self.assertEqual(after['status'], 'pending_projection')
        self.assertEqual(after['payload'], before['payload'])
        resolved = self.discard(sid, turn_a, 1)
        self.assertEqual(resolved.status_code, 200, resolved.text)
        self.assertEqual(resolved.json()['outcome'], 'already_applied')
        detail = self.client.get(self.base + '/' + sid + '?lang=en').json()
        self.assertEqual(
            [m['content'] for m in detail['messages']],
            ['applied question', 'applied answer'],
        )

    def test_discard_known_pending_or_legacy_wrong_rev_is_stale(self):
        pending_sid = self.create()
        pending_tid = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            self.assertEqual(
                self.ask(pending_sid, 1, 'pending question', turn_id=pending_tid).status_code, 503
            )
        res = self.discard(pending_sid, pending_tid, 2)
        self.assertEqual(res.status_code, 409, res.text)
        self.assertEqual(res.json()['detail'], 'session_stale')
        self.assertEqual(self.commit_row(pending_sid)['status'], 'pending_projection')

        legacy_sid = self.create()
        legacy_tid = str(uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp(),'legacy',clock_timestamp())""",
                (legacy_tid, *self.identity, legacy_sid),
            )
        res = self.discard(legacy_sid, legacy_tid, 2)
        self.assertEqual(res.status_code, 409, res.text)
        self.assertEqual(res.json()['detail'], 'session_stale')
        self.assertEqual(self.commit_row(legacy_sid)['status'], 'legacy')

    def test_pending_discard_detects_projected_lost_ack_and_keeps_work(self):
        sid = self.create()
        turn_id = str(uuid4())
        with patch.object(agent, '_completion_turn', return_value={'text': 'durable answer'}), \
                patch.object(store, 'commit_staged_pair', side_effect=store.ChatStoreError('chat_unavailable')):
            failed = self.ask(sid, 1, 'durable question', turn_id=turn_id)
        self.assertEqual(failed.status_code, 503, failed.text)
        with patch.object(chat_outbox, 'settle', return_value=False):
            res = self.client.post(
                self.base + '/' + sid + '/recover',
                json={'turn_id': turn_id, 'expected_session_rev': 1},
            )
        self.assertEqual(res.status_code, 503, res.text)
        self.assertEqual(self.commit_row(sid)['status'], 'pending_projection')
        self.assertEqual(store.get_session_meta(*self.identity, sid)[0]['rev'], 2)
        res = self.discard(sid, turn_id, 1)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'already_applied')
        settled = self.commit_row(sid)
        self.assertEqual(settled['status'], 'projected')
        self.assertIsNotNone(settled['settled_at'])
        self.assertIsNotNone(settled['payload'])
        detail = self.client.get(self.base + '/' + sid + '?lang=en').json()
        self.assertEqual(
            [m['content'] for m in detail['messages']], ['durable question', 'durable answer']
        )

    def test_discard_retires_stranded_legacy_and_keeps_applied_legacy_non_replayable(self):
        sid = self.create()
        legacy_tid = str(uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp(),'legacy',clock_timestamp())""",
                (legacy_tid, *self.identity, sid),
            )
        self.assertEqual(self.client.get(self.base + '/' + sid).json()['messages'], [])
        res = self.discard(sid, legacy_tid, 1)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'discarded')
        row = self.commit_row(sid)
        self.assertEqual(row['status'], 'deleted')
        self.assertIsNone(row['payload'])
        self.assertEqual(self.client.get(self.base + '/' + sid).json()['messages'], [])
        with patch.object(agent, '_completion_turn', return_value={'text': 'new answer'}):
            ok = self.ask(sid, 1, 'new question')
        self.assertEqual(ok.status_code, 200, ok.text)
        replay = self.ask(sid, 2, 'new question', turn_id=legacy_tid)
        self.assertEqual(replay.status_code, 404, replay.text)

        applied_sid = self.create()
        applied_tid = str(uuid4())
        uid, wid = self.identity
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp(),'legacy',clock_timestamp())""",
                (applied_tid, uid, wid, applied_sid),
            )
        lease = store.acquire_lease(uid, wid, applied_sid)
        store.append_pair_with_sources(
            uid,
            wid,
            applied_sid,
            1,
            lease,
            scope='workspace',
            user_prompt='legacy question',
            assistant_res={'answer': 'legacy answer'},
            anchor_note_id=None,
            source_ids=[],
            config_id=None,
        )
        store._get_client().hset(store._meta_key(uid, wid, applied_sid), 'last_turn_id', applied_tid)
        res = self.discard(applied_sid, applied_tid, 1)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'already_applied')
        with self.db() as c:
            still = c.execute(
                'SELECT status, payload FROM chat_turn_commits WHERE session_id=%s',
                (applied_sid,),
            ).fetchone()
        self.assertEqual(still['status'], 'legacy')
        self.assertIsNone(still['payload'])
        self.assertEqual(
            self.client.post(
                self.base + '/' + applied_sid + '/recover',
                json={'turn_id': applied_tid, 'expected_session_rev': 1},
            ).status_code,
            409,
        )
        self.assertEqual(
            self.ask(applied_sid, 2, 'legacy question', turn_id=applied_tid).status_code,
            409,
        )

    def test_deletion_marker_retry_rotates_past_failing_sixteen(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 200)
        uid, wid = self.identity
        keys = (uid, wid, sid)
        redis = store._get_client()
        self.assertTrue(redis.exists(store._msgs_key(*keys)))
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_session_deletions(user_id,workspace_id,session_id,deleted_at)
                   SELECT %s,%s,gen_random_uuid(),clock_timestamp()-interval '1 day'
                   FROM generate_series(1,16)""",
                (uid, wid),
            )
            c.execute(
                """INSERT INTO chat_session_deletions(user_id,workspace_id,session_id,deleted_at)
                   VALUES (%s,%s,%s,clock_timestamp())""",
                (uid, wid, sid),
            )
            bad = {
                str(row['session_id'])
                for row in c.execute(
                    """SELECT session_id FROM chat_session_deletions
                       WHERE user_id=%s AND workspace_id=%s AND session_id<>%s""",
                    (uid, wid, sid),
                ).fetchall()
            }
        real_delete = store.delete_session

        def failing_delete(row_uid, row_wid, row_sid):
            if row_sid in bad:
                raise store.ChatStoreError('chat_unavailable')
            return real_delete(row_uid, row_wid, row_sid)

        with patch.object(store, 'delete_session', side_effect=failing_delete):
            for _ in range(3):
                chat._cleanup_best_effort(uid, wid, time.monotonic() + 5.0)
        self.assertFalse(redis.exists(store._msgs_key(*keys)))
        with self.db() as c:
            marker = c.execute(
                'SELECT redis_cleaned_at FROM chat_session_deletions WHERE session_id=%s',
                (sid,),
            ).fetchone()
            self.assertIsNotNone(marker['redis_cleaned_at'])
            attempted = c.execute(
                """SELECT count(*) AS n FROM chat_session_deletions
                   WHERE user_id=%s AND workspace_id=%s AND session_id<>%s
                     AND last_attempt_at IS NOT NULL""",
                (uid, wid, sid),
            ).fetchone()['n']
        self.assertGreaterEqual(attempted, 16)

    def test_missing_metadata_check_not_starved_by_sixteen_live_sessions(self):
        uid, wid = self.identity
        live_ids = []
        for _ in range(16):
            session = store.create_session(uid, wid)
            live_ids.append(session['id'])
            self.ids.append((uid, wid, session['id']))
        stale_sid = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, stale_sid))
        with self.db() as c:
            for sid in live_ids:
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,status,settled_at)
                       VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '2 days','legacy',
                         clock_timestamp()-interval '2 days')""",
                    (str(uuid4()), uid, wid, sid),
                )
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '1 day','legacy',
                     clock_timestamp()-interval '1 day')""",
                (str(uuid4()), uid, wid, stale_sid),
            )
        store._get_client().delete(store._meta_key(uid, wid, stale_sid))
        chat._cleanup_best_effort(uid, wid, time.monotonic() + 5.0)
        with self.db() as c:
            stale_row = c.execute(
                'SELECT status FROM chat_turn_commits WHERE session_id=%s',
                (stale_sid,),
            ).fetchone()
            live_statuses = [
                row['status']
                for row in c.execute(
                    'SELECT status FROM chat_turn_commits WHERE session_id=ANY(%s::uuid[])',
                    (live_ids,),
                ).fetchall()
            ]
        self.assertEqual(stale_row['status'], 'deleted')
        self.assertEqual(live_statuses, ['legacy'] * 16)

    def test_create_cleanup_pipeline_beats_latency_and_touches_marker(self):
        uid, wid = self.identity
        live_ids = []
        for _ in range(16):
            session = store.create_session(uid, wid)
            live_ids.append(session['id'])
            self.ids.append((uid, wid, session['id']))
        stale_sid = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, stale_sid))
        marker_sid = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, marker_sid))
        with self.db() as c:
            for sid in live_ids:
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,status,settled_at)
                       VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '2 days','legacy',
                         clock_timestamp()-interval '2 days')""",
                    (str(uuid4()), uid, wid, sid),
                )
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '1 day','legacy',
                     clock_timestamp()-interval '1 day')""",
                (str(uuid4()), uid, wid, stale_sid),
            )
            c.execute(
                """INSERT INTO chat_session_deletions(user_id,workspace_id,session_id,deleted_at)
                   VALUES (%s,%s,%s,clock_timestamp()-interval '1 hour')""",
                (uid, wid, marker_sid),
            )
        store._get_client().delete(store._meta_key(uid, wid, stale_sid))
        real_client = store._get_client()

        class SlowPipeline:
            def __init__(self, inner):
                self.inner = inner

            def exists(self, *args):
                return self.inner.exists(*args)

            def execute(self):
                time.sleep(0.04)
                return self.inner.execute()

            def __getattr__(self, name):
                return getattr(self.inner, name)

        class SlowClient:
            def __getattr__(self, name):
                return getattr(real_client, name)

            def exists(self, key):
                time.sleep(0.04)
                return real_client.exists(key)

            def pipeline(self, *args, **kwargs):
                return SlowPipeline(real_client.pipeline(*args, **kwargs))

        with patch.object(store, '_get_client', return_value=SlowClient()):
            for _ in range(3):
                created = self.client.post(self.base, json={})
                self.assertEqual(created.status_code, 201, created.text)
                self.ids.append((*self.identity, created.json()['id']))
        with self.db() as c:
            stale_row = c.execute(
                'SELECT status FROM chat_turn_commits WHERE session_id=%s', (stale_sid,)
            ).fetchone()
            marker = c.execute(
                'SELECT redis_cleaned_at FROM chat_session_deletions WHERE session_id=%s',
                (marker_sid,),
            ).fetchone()
        self.assertEqual(stale_row['status'], 'deleted')
        self.assertIsNotNone(marker['redis_cleaned_at'])
        self.assertFalse(store.session_exists(uid, wid, marker_sid))

    def test_cleanup_cursor_advances_pending_scan_under_latency(self):
        uid, wid = self.identity
        live_ids = []
        for _ in range(16):
            session = store.create_session(uid, wid)
            live_ids.append(session['id'])
            self.ids.append((uid, wid, session['id']))
        stale_sid = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, stale_sid))
        with self.db() as c:
            for sid in live_ids:
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,request_hash,payload,status,settled_at)
                       VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '40 days',
                         %s,%s,'pending_projection',NULL)""",
                    (str(uuid4()), uid, wid, sid, b'\x01' * 32, b'x'),
                )
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,request_hash,payload,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '36 days',
                     %s,%s,'pending_projection',NULL)""",
                (str(uuid4()), uid, wid, stale_sid, b'\x02' * 32, b'y'),
            )
        store._get_client().delete(store._meta_key(uid, wid, stale_sid))
        real_existing = store.existing_session_ids

        def slow_existing(row_uid, row_wid, sids):
            time.sleep(0.27)
            return real_existing(row_uid, row_wid, sids)

        with patch.object(store, 'existing_session_ids', side_effect=slow_existing):
            for _ in range(3):
                self.create()
        with self.db() as c:
            stale = c.execute(
                'SELECT status FROM chat_turn_commits WHERE session_id=%s', (stale_sid,)
            ).fetchone()
            live = c.execute(
                """SELECT count(*) AS n FROM chat_turn_commits
                   WHERE session_id=ANY(%s::uuid[]) AND status='pending_projection'""",
                (live_ids,),
            ).fetchone()['n']
        self.assertEqual(stale['status'], 'deleted')
        self.assertEqual(live, 16)

    def test_cleanup_cursor_advances_settled_scan_under_latency(self):
        uid, wid = self.identity
        live_ids = []
        for _ in range(16):
            session = store.create_session(uid, wid)
            live_ids.append(session['id'])
            self.ids.append((uid, wid, session['id']))
        stale_sid = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, stale_sid))
        with self.db() as c:
            for sid in live_ids:
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,status,settled_at)
                       VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '2 days','legacy',
                         clock_timestamp()-interval '2 days')""",
                    (str(uuid4()), uid, wid, sid),
                )
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '1 day','legacy',
                     clock_timestamp()-interval '1 day')""",
                (str(uuid4()), uid, wid, stale_sid),
            )
        store._get_client().delete(store._meta_key(uid, wid, stale_sid))
        real_existing = store.existing_session_ids

        def slow_existing(row_uid, row_wid, sids):
            time.sleep(0.27)
            return real_existing(row_uid, row_wid, sids)

        with patch.object(store, 'existing_session_ids', side_effect=slow_existing):
            for _ in range(3):
                self.create()
        with self.db() as c:
            stale = c.execute(
                'SELECT status FROM chat_turn_commits WHERE session_id=%s', (stale_sid,)
            ).fetchone()
            live = c.execute(
                """SELECT count(*) AS n FROM chat_turn_commits
                   WHERE session_id=ANY(%s::uuid[]) AND status='legacy'""",
                (live_ids,),
            ).fetchone()['n']
        self.assertEqual(stale['status'], 'deleted')
        self.assertEqual(live, 16)

    def test_cleanup_alternates_scans_to_avoid_mixed_starvation(self):
        uid, wid = self.identity
        ids = [store.create_session(uid, wid)['id'] for _ in range(18)]
        self.ids.extend((uid, wid, sid) for sid in ids)
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     created_at,request_hash,payload,status,settled_at)
                   VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '40 days',
                     %s,%s,'pending_projection',NULL)""",
                (str(uuid4()), uid, wid, ids[0], b'\x01' * 32, b'x'),
            )
            for sid in ids[1:]:
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,status,settled_at)
                       VALUES (%s,%s,%s,%s,1,2,clock_timestamp()-interval '2 days','legacy',
                         clock_timestamp()-interval '2 days')""",
                    (str(uuid4()), uid, wid, sid),
                )
        store._get_client().delete(store._meta_key(uid, wid, ids[-1]))
        real_existing = store.existing_session_ids

        def slow_existing(row_uid, row_wid, sids):
            time.sleep(0.27)
            return real_existing(row_uid, row_wid, sids)

        with patch.object(store, 'existing_session_ids', side_effect=slow_existing):
            for _ in range(5):
                self.create()
        with self.db() as c:
            stale = c.execute(
                'SELECT status FROM chat_turn_commits WHERE session_id=%s', (ids[-1],)
            ).fetchone()
            live = c.execute(
                """SELECT count(*) AS n FROM chat_turn_commits
                   WHERE session_id=ANY(%s::uuid[]) AND status='legacy'""",
                (ids[1:-1],),
            ).fetchone()['n']
        self.assertEqual(stale['status'], 'deleted')
        self.assertEqual(live, 16)

    def test_cleanup_cursor_cache_stays_bounded_on_empty_scans(self):
        with patch.dict(chat._CLEANUP_CURSORS, {}, clear=True), \
                patch.dict(chat._CLEANUP_SCAN_ORDER, {}, clear=True):
            for _ in range(chat._CLEANUP_CURSOR_LIMIT):
                chat._CLEANUP_CURSORS[(str(uuid4()), self.wid, 'pending')] = (
                    'epoch',
                    str(uuid4()),
                )
            self.create()
            self.assertLessEqual(len(chat._CLEANUP_CURSORS), chat._CLEANUP_CURSOR_LIMIT)
            self.assertLessEqual(len(chat._CLEANUP_SCAN_ORDER), chat._CLEANUP_CURSOR_LIMIT)

    def test_marker_attempt_is_recorded_before_slow_redis_failure(self):
        uid, wid = self.identity
        marker_one = str(uuid4())
        marker_two = store.create_session(uid, wid)['id']
        self.ids.append((uid, wid, marker_two))
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_session_deletions(user_id,workspace_id,session_id,deleted_at)
                   VALUES (%s,%s,%s,clock_timestamp()-interval '2 hours'),
                          (%s,%s,%s,clock_timestamp()-interval '1 hour')""",
                (uid, wid, marker_one, uid, wid, marker_two),
            )
        real_delete = store.delete_session
        attempts = []

        def fail_first(row_uid, row_wid, row_sid):
            attempts.append(row_sid)
            if row_sid == marker_one:
                time.sleep(0.46)
                raise store.ChatStoreError('chat_unavailable')
            return real_delete(row_uid, row_wid, row_sid)

        with patch.object(store, 'delete_session', side_effect=fail_first):
            chat._cleanup_best_effort(uid, wid, time.monotonic() + 0.4)
            self.assertEqual(attempts, [marker_one])
            with self.db() as c:
                first = c.execute(
                    """SELECT last_attempt_at, redis_cleaned_at FROM chat_session_deletions
                       WHERE session_id=%s""",
                    (marker_one,),
                ).fetchone()
                second = c.execute(
                    """SELECT last_attempt_at, redis_cleaned_at FROM chat_session_deletions
                       WHERE session_id=%s""",
                    (marker_two,),
                ).fetchone()
            self.assertIsNotNone(first['last_attempt_at'])
            self.assertIsNone(first['redis_cleaned_at'])
            self.assertIsNone(second['last_attempt_at'])
            self.assertIsNone(second['redis_cleaned_at'])
            attempts.clear()
            chat._cleanup_best_effort(uid, wid, time.monotonic() + 5.0)
            self.assertEqual(attempts[0], marker_two)
            with self.db() as c:
                cleaned = c.execute(
                    """SELECT redis_cleaned_at FROM chat_session_deletions
                       WHERE session_id=%s""",
                    (marker_two,),
                ).fetchone()
            self.assertIsNotNone(cleaned['redis_cleaned_at'])
        self.assertFalse(store.session_exists(uid, wid, marker_two))

    def test_delete_uses_scoped_exists_and_turn_id_queries(self):
        sid = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(sid, 1, 'question').status_code, 200)
        statements = []
        real_db = self.db

        @contextlib.contextmanager
        def recording_db():
            with real_db() as conn:
                class Recording:
                    def execute(self, sql, args=None):
                        statements.append(sql)
                        return conn.execute(sql, args)

                    def __getattr__(self, name):
                        return getattr(conn, name)

                yield Recording()

        with patch.object(chat, 'db', recording_db), patch.object(workspace_api, 'db', recording_db):
            res = self.client.delete(self.base + '/' + sid)
        self.assertEqual(res.status_code, 204, res.text)
        normalized = [' '.join(sql.split()) for sql in statements if 'chat_turn_commits' in sql]
        self.assertTrue(any('SELECT turn_id FROM chat_turn_commits' in sql for sql in normalized))
        self.assertFalse(any('SELECT * FROM chat_turn_commits' in sql for sql in normalized))

        sid2 = self.create()
        with patch.object(agent, '_completion_turn', return_value={'text': 'answer'}):
            self.assertEqual(self.ask(sid2, 1, 'question').status_code, 200)
        store._get_client().delete(store._meta_key(*self.identity, sid2))
        statements.clear()
        with patch.object(chat, 'db', recording_db), patch.object(workspace_api, 'db', recording_db):
            res = self.client.delete(self.base + '/' + sid2)
        self.assertIn(res.status_code, (204, 404), res.text)
        normalized = [' '.join(sql.split()) for sql in statements if 'chat_turn_commits' in sql]
        self.assertTrue(
            any('SELECT EXISTS(' in sql and 'chat_turn_commits' in sql for sql in normalized)
        )
        self.assertFalse(any('SELECT * FROM chat_turn_commits' in sql for sql in normalized))

    def test_session_detail_proposal_refs_expiry_and_discard_cancel(self):
        with self.db() as c:
            c.execute("UPDATE workspace_members SET role='editor' WHERE workspace_id=%s AND user_id=%s",
                      (DEFAULT, self.uid))
        sid = self.create()
        call = dict(tool_calls=[dict(call_id='abc', name='create_page', arguments=json.dumps({
            'parent_id': None, 'title': 'Session Proposal', 'body': 'body', 'icon': None,
        }))], assistant_message={'role': 'assistant'})
        for attempt in range(2):
            with patch.object(agent, '_completion_turn', side_effect=[call]) as turn:
                res = self.ask(sid, 1, 'make a page', lang='en')
            self.assertEqual(res.status_code, 200, res.text)
            self.assertEqual(turn.call_count, 1 if attempt == 0 else 0)
            ref = res.json()['proposal']
            if attempt == 0:
                first_ref = ref
            else:
                self.assertEqual(ref['proposal_id'], first_ref['proposal_id'])
                self.assertEqual(ref['turn_id'], first_ref['turn_id'])
        detail = self.client.get(f'{self.base}/{sid}')
        self.assertEqual(detail.status_code, 200, detail.text)
        assistant = [m for m in detail.json()['messages'] if m['role'] == 'assistant'][-1]
        self.assertEqual(assistant['proposal']['proposal_id'], first_ref['proposal_id'])
        self.assertEqual(assistant['proposal']['status'], 'pending')
        self.assertEqual(assistant['proposal']['turn_id'], first_ref['turn_id'])
        self.assertNotIn('preview', assistant['proposal'])
        # logical expiry appears in detail before cleanup
        with self.db() as c:
            c.execute(
                """UPDATE agent_action_proposals
                   SET created_at=t.now-interval '20 minutes', expires_at=t.now-interval '5 minutes'
                   FROM (SELECT clock_timestamp() AS now) t
                   WHERE proposal_id=%s""",
                (first_ref['proposal_id'],),
            )
        detail = self.client.get(f'{self.base}/{sid}').json()
        assistant = [m for m in detail['messages'] if m['role'] == 'assistant'][-1]
        self.assertEqual(assistant['proposal']['status'], 'expired')
        chat._cleanup_best_effort(self.uid, DEFAULT, time.monotonic() + 5.0)
        with self.db() as c:
            row = c.execute(
                'SELECT status,payload,decided_at FROM agent_action_proposals WHERE proposal_id=%s',
                (first_ref['proposal_id'],),
            ).fetchone()
        self.assertEqual(row['status'], 'expired')
        self.assertIsNone(row['payload'])
        self.assertIsNotNone(row['decided_at'])
        # discard pending exact turn cancels its pending proposal
        sid2 = self.create()
        meta = store.get_session_meta(self.uid, DEFAULT, sid2)[0]
        req_rev = meta['rev']
        turn_id = str(uuid4())
        from app import chat_outbox
        digest = chat_outbox.request_hash({'prompt': 'pending'}, sid2, req_rev)
        with self.db() as c:
            c.execute(
                """INSERT INTO chat_turn_commits(
                     turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                     request_hash,payload,status,settled_at)
                   VALUES(%s,%s,%s,%s,%s,%s,%s,%s,'pending_projection',NULL)""",
                (turn_id, self.uid, DEFAULT, sid2, req_rev, req_rev + 1, digest, b'turn-cipher'),
            )
            now = c.execute('SELECT clock_timestamp() AS now').fetchone()['now']
            proposal_id = str(uuid4())
            c.execute(
                """INSERT INTO agent_action_proposals(
                     proposal_id,user_id,workspace_id,session_id,turn_id,
                     status,payload,created_at,expires_at)
                   VALUES(%s,%s,%s,%s,%s,'pending',%s,%s,%s+interval '15 minutes')""",
                (proposal_id, self.uid, DEFAULT, sid2, turn_id, b'proposal-cipher', now, now),
            )
        res = self.client.post(f'{self.base}/{sid2}/pending/discard', json={
            'turn_id': turn_id, 'expected_session_rev': req_rev,
        })
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()['outcome'], 'discarded')
        with self.db() as c:
            row = c.execute(
                'SELECT status,payload,decided_at FROM agent_action_proposals WHERE proposal_id=%s',
                (proposal_id,),
            ).fetchone()
        self.assertEqual(row['status'], 'cancelled')
        self.assertIsNone(row['payload'])
        self.assertIsNotNone(row['decided_at'])
    def _stream_ask(self, sid, rev, prompt, **kw):
        return self.client.post(
            '/api/agent/run',
            json=dict(session_id=sid, expected_session_rev=rev, prompt=prompt, **kw),
            headers={'Accept': 'application/x-ndjson'},
        )

    @staticmethod
    def _stream_events(response):
        return [json.loads(line) for line in response.text.splitlines() if line.strip()]

    def test_stream_exact_accept_headers_events_and_durable_result(self):
        sid = self.create()
        call = dict(
            tool_calls=[dict(call_id='s1', name='list_notes',
                             arguments=json.dumps(dict(query=None, limit=None)))],
            assistant_message={'role': 'assistant'},
        )
        with patch.object(agent, '_completion_turn', side_effect=[call, {'text': 'stream answer'}]), \
                patch.object(agent.read_service, 'search_notes', return_value=[]):
            res = self._stream_ask(sid, 1, 'show inventory', lang='en')
        self.assertEqual(res.status_code, 200, res.text)
        self.assertTrue(res.headers['content-type'].startswith('application/x-ndjson'))
        self.assertEqual(res.headers['cache-control'], 'no-store')
        self.assertEqual(res.headers['x-accel-buffering'], 'no')
        self.assertEqual(res.headers['vary'], 'Accept')
        self.assertNotIn('content-length', res.headers)
        self.assertIn("default-src 'self'", res.headers['content-security-policy'])
        self.assertEqual(res.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(res.headers['referrer-policy'], 'no-referrer')
        events = self._stream_events(res)
        self.assertEqual(events[0], {'type': 'status', 'stage': 'preparing'})
        self.assertEqual(events[-1]['type'], 'done')
        self.assertTrue(any(e.get('type') == 'status' and e.get('stage') == 'choosing' for e in events))
        starts = [e for e in events if e.get('type') == 'step_start']
        ends = [e for e in events if e.get('type') == 'step_end']
        self.assertTrue(starts and ends)
        for start in starts:
            self.assertEqual(set(start), {'type', 'id', 'step'})
            self.assertEqual(set(start['step']), {'tool', 'label', 'kind', 'status', 'detail'})
            self.assertEqual(start['step']['status'], 'running')
            self.assertEqual(start['step']['detail'], '')
            self.assertNotIn('target', start['step'])
        for start in starts:
            match = next((e for e in ends if e['id'] == start['id']), None)
            self.assertIsNotNone(match)
            self.assertEqual(match['step']['tool'], start['step']['tool'])
            self.assertIn(match['step']['status'], ('done', 'error'))
            self.assertIsInstance(match['step']['duration_ms'], int)
            self.assertTrue(0 <= match['step']['duration_ms'] <= 120000)
        done = events[-1]
        self.assertEqual(set(done), {'type', 'result'})
        self.assertEqual(done['result']['answer'], 'stream answer')
        self.assertEqual([s['tool'] for s in done['result']['steps']],
                         [s['tool'] for s in done['result']['steps']])
        self.assertIn('list_notes', [s['tool'] for s in done['result']['steps']])
        # The durable pair exists exactly once and a buffered replay is idempotent.
        meta, stored_msgs, _titles = store.get_session(*self.identity, sid)
        self.assertEqual(meta['rev'], 2)
        self.assertEqual(len([m for m in stored_msgs if m['role'] == 'assistant']), 1)
        with patch.object(agent, '_completion_turn') as provider:
            replay = self.client.post('/api/agent/run', json=dict(
                session_id=sid, expected_session_rev=1, turn_id=done['result']['turn_id'],
                prompt='show inventory', lang='en',
            ))
        self.assertEqual(replay.status_code, 200, replay.text)
        provider.assert_not_called()
        self.assertEqual(replay.json()['turn_id'], done['result']['turn_id'])
        self.assertEqual(replay.json()['answer'], 'stream answer')
        self.assertEqual(replay.json()['steps'], done['result']['steps'])

    def test_stream_revocation_before_read_end_and_during_provider(self):
        sid = self.create()
        # Revocation between completed read and the second bounds check.
        orig_read = agent.read_service.read_note

        def revoke_after_read(nid, allowed_ids):
            note = orig_read(nid, allowed_ids)
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
            return note

        call = dict(
            tool_calls=[dict(call_id='r1', name='read_note',
                             arguments=json.dumps(dict(note_id=self.nid)))],
            assistant_message={'role': 'assistant'},
        )
        with patch.object(agent, '_completion_turn', side_effect=[call, {'text': 'must not finish'}]), \
                patch.object(agent.read_service, 'read_note', side_effect=revoke_after_read):
            res = self._stream_ask(sid, 1, 'read the note', scope='workspace', lang='en')
        self.assertEqual(res.status_code, 200, res.text)
        events = self._stream_events(res)
        starts = [e for e in events if e.get('type') == 'step_start']
        ends = [e for e in events if e.get('type') == 'step_end']
        self.assertTrue(any(s['step']['tool'] == 'read_note' for s in starts))
        self.assertFalse(any(s['step'].get('target') for s in starts))
        # The aborted read has no end and no target; terminal error is sanitized.
        self.assertFalse(any(e['step']['tool'] == 'read_note' for e in ends))
        self.assertFalse(any(e.get('type') == 'done' for e in events))
        self.assertEqual(events[-1]['type'], 'error')
        self.assertEqual(events[-1]['status'], 403)
        self.assertEqual(events[-1]['detail'], 'Source access revoked')
        meta, stored_msgs, _titles = store.get_session(*self.identity, sid)
        self.assertEqual(meta['rev'], 1)
        self.assertEqual([m for m in stored_msgs if m['role'] == 'assistant'], [])

        # Revocation while a second provider call is held after a tool source was collected.
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=false WHERE id=%s', (self.nid,))
        sid2 = self.create()
        first = dict(
            tool_calls=[dict(call_id='l1', name='list_notes',
                             arguments=json.dumps(dict(query=None, limit=None)))],
            assistant_message={'role': 'assistant'},
        )

        calls = []

        def provider(*args, **kwargs):
            if not calls:
                calls.append(args)
                return first
            with self.db() as c:
                c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
            calls.append(args)
            return {'text': 'must discard after revocation'}

        with patch.object(agent, '_completion_turn', side_effect=provider), \
                patch.object(agent.read_service, 'search_notes', return_value=[]):
            res2 = self._stream_ask(sid2, 1, 'show inventory', lang='en')
        self.assertEqual(res2.status_code, 200, res2.text)
        events2 = self._stream_events(res2)
        self.assertEqual(len(calls), 2)
        self.assertFalse(any(e.get('type') == 'done' for e in events2))
        self.assertEqual(events2[-1]['type'], 'error')
        self.assertEqual(events2[-1]['status'], 409)
        self.assertEqual(events2[-1]['detail'], 'Source access changed')
        meta2, stored_msgs2, _titles2 = store.get_session(*self.identity, sid2)
        self.assertEqual(meta2['rev'], 1)
        self.assertEqual([m for m in stored_msgs2 if m['role'] == 'assistant'], [])

    def test_stream_preterminal_frames_never_leak_secrets_or_private_data(self):
        sid = self.create()
        secret = 'sk-' + 'q' * 32
        with self.db() as c:
            c.execute('UPDATE notes SET title=%s, body=%s WHERE id=%s',
                      ('Stream Title https://private.invalid/x ' + secret,
                       'DRAFT_BODY_SECRET ' + secret, self.nid))
        first = dict(
            tool_calls=[
                dict(call_id='a1', name='search_notes',
                     arguments=json.dumps({'query': '2026', 'mode': 'keyword'})),
                dict(call_id='a2', name='read_note',
                     arguments=json.dumps({'note_id': self.nid})),
            ],
            assistant_message={'role': 'assistant'},
        )
        with patch.object(agent, '_completion_turn', side_effect=[first, {'text': 'safe answer'}]), \
                patch.object(agent.read_service, 'search_notes', return_value=[]):
            res = self._stream_ask(sid, 1, '2026 질문', scope='note', note_id=self.nid,
                                   draft_body='DRAFT_BODY_SECRET', lang='ko')
        self.assertEqual(res.status_code, 200, res.text)
        events = self._stream_events(res)
        preterminal = events[:-1]
        raw = '\n'.join(json.dumps(e, ensure_ascii=False) for e in preterminal)
        for forbidden in (secret, 'DRAFT_BODY_SECRET', 'https://private.invalid',
                          self.nid, 'sk-'):
            self.assertNotIn(forbidden, raw)
        for event in preterminal:
            self.assertIn(event['type'], {'status', 'step_start', 'step_end', 'heartbeat'})
            if event['type'] in ('step_start', 'step_end'):
                self.assertNotIn('summary', event['step'])
                self.assertNotEqual(event['step']['tool'], 'reasoning')
                if event['type'] == 'step_start':
                    self.assertEqual(event['step']['status'], 'running')
                    self.assertNotIn('target', event['step'])
                if event['type'] == 'step_end':
                    target = event['step'].get('target')
                    if target is not None:
                        self.assertEqual(target, '2026')
        self.assertEqual(events[-1]['type'], 'done')
        self.assertEqual(events[-1]['result']['answer'], 'safe answer')

    def test_failed_tool_metadata_source_hides_pair_and_steps_persist_sanitized(self):
        sid = self.create()
        call = dict(tool_calls=[dict(call_id='abc', name='list_notes',
                                     arguments=json.dumps(dict(query=None, limit=None)))],
                    assistant_message={'role': 'assistant'})
        with patch.object(agent, '_completion_turn', side_effect=[call, agent.ModelFailure('timeout')]), \
                patch.object(agent.read_service, 'search_notes', return_value=[]):
            res = self.ask(sid, 1, 'show inventory', lang='en')
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body['mode'], 'local_rag')
        tools = [s['tool'] for s in body['steps']]
        self.assertIn('list_notes', tools)
        self.assertIn('llm_fallback', tools)
        allowed = {'tool', 'label', 'status', 'detail', 'kind', 'target', 'duration_ms', 'summary', 'partial'}
        for step in body['steps']:
            self.assertTrue(set(step).issubset(allowed))
            self.assertIsInstance(step['duration_ms'], int)
            self.assertLessEqual(len(step['detail']), 120)
        # Authorized session detail exposes sanitized persisted steps.
        detail = self.client.get(self.base + '/' + sid).json()
        for msg in detail['messages']:
            if msg.get('response'):
                for step in msg['response']['steps']:
                    self.assertTrue(set(step).issubset(allowed))
        # The metadata-only note returned by list_notes is in the persisted provenance set.
        meta, stored_msgs, _titles = store.get_session(*self.ids[0])
        source_ids = set(stored_msgs[-1].get('source_ids') or [])
        self.assertIn(self.nid, source_ids)
        self.assertNotIn('body', json.dumps(stored_msgs[-1]['response']['steps']))
        # Revoking that metadata-only source hides the entire pair.
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,))
        hidden = self.client.get(self.base + '/' + sid).json()
        self.assertTrue(all(m.get('unavailable') for m in hidden['messages']))
        self.assertNotIn('show inventory', json.dumps(hidden))

    def test_direct_response_steps_normalized_and_sanitized(self):
        secret = 'sk-' + 'v' * 32
        with patch.object(agent, '_call_external_llm', return_value='hi') as plain:
            res = self.client.post('/api/agent/run', json={'scope': 'chat', 'prompt': 'hello', 'lang': 'en'})
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        self.assertEqual(data['answer'], 'hi')
        self.assertTrue(data['steps'])
        allowed = {'tool', 'label', 'status', 'detail', 'kind', 'target', 'duration_ms', 'summary', 'partial'}
        for step in data['steps']:
            self.assertTrue(set(step).issubset(allowed))
            self.assertNotIn(secret, json.dumps(step))
        synth = [s for s in data['steps'] if s['tool'] == 'llm_synthesis']
        self.assertTrue(synth)
        self.assertEqual(synth[-1]['kind'], 'synth')
        self.assertIsInstance(synth[-1]['duration_ms'], int)
        self.assertFalse(data['replace_allowed'])

    def test_title_only_draft_suppresses_reasoning_across_persistence(self):
        reasoning = {
            'type': 'reasoning', 'id': 'rs_1',
            'summary': [{'type': 'summary_text', 'text': 'Private draft marker.'}],
        }
        message = {
            'type': 'message', 'id': 'msg_1', 'status': 'completed',
            'content': [{'type': 'output_text', 'text': 'answer'}],
        }
        with self.db() as c:
            saved_body = c.execute('SELECT body FROM notes WHERE id=%s', (self.nid,)).fetchone()['body']
        for scope, extra in (('workspace', {'draft_body': saved_body}), ('note', {})):
            sid = self.create()
            with patch.object(agent, '_uses_openai_responses', return_value=True), \
                    patch.object(agent, '_responses_turn', return_value={
                        'text': 'answer', 'output': [reasoning, message]}):
                res = self.ask(
                    sid, 1, 'please help', scope=scope, note_id=self.nid,
                    draft_title='Private draft marker.', lang='en', **extra,
                )
            self.assertEqual(res.status_code, 200, res.text)
            body = res.json()
            self.assertNotIn('reasoning', [step['tool'] for step in body['steps']])
            self.assertNotIn('Private draft marker.', json.dumps(body['steps']))
            meta, stored_msgs, _titles = store.get_session(*self.identity, sid)
            assistant = [msg for msg in stored_msgs if msg['role'] == 'assistant'][-1]
            self.assertNotIn('Private draft marker.', json.dumps(assistant['response']['steps']))
            detail = self.client.get(self.base + '/' + sid)
            self.assertEqual(detail.status_code, 200, detail.text)
            detail_assistant = [
                msg for msg in detail.json()['messages'] if msg['role'] == 'assistant'
            ][-1]
            self.assertNotIn('Private draft marker.', json.dumps(detail_assistant['response']['steps']))
            self.assertNotIn('Private draft marker.', detail.text)

    def test_decoder_failure_proposal_suppresses_reasoning_across_persistence(self):
        import httpx
        marker = 'DecodedProposalTitleMarker'
        first_body = json.dumps({
            'status': 'completed',
            'output': [
                {
                    'type': 'reasoning', 'id': 'rs_dec',
                    'summary': [{'type': 'summary_text', 'text': f'Planning {marker}.'}],
                },
                {
                    'type': 'function_call', 'id': 'fc_l1', 'call_id': 'c_l1',
                    'status': 'completed', 'name': 'list_notes',
                    'arguments': '{"limit":1,"query":null}',
                },
            ],
        }).encode()
        cases = (
            ('incomplete_proposal', json.dumps({
                'status': 'completed',
                'output': [{
                    'type': 'function_call', 'id': 'fc_p1', 'call_id': 'c_p1',
                    'status': 'incomplete', 'name': 'create_page',
                    'arguments': json.dumps({'parent_id': None, 'title': marker, 'body': '', 'icon': None}),
                }],
            }).encode()),
            ('failed_envelope_provider_error', json.dumps({
                'status': 'failed',
                'error': {'code': 'server_error', 'message': 'Generation failed'},
                'output': [{
                    'type': 'function_call', 'id': 'fc_p2', 'call_id': 'c_p2',
                    'status': 'incomplete', 'name': 'create_page',
                    'arguments': json.dumps({'parent_id': None, 'title': marker, 'body': '', 'icon': None}),
                }],
            }).encode()),
        )
        client = httpx.AsyncClient
        for label, second_body in cases:
            with self.subTest(case=label):
                sid = self.create()
                replies = iter([first_body, second_body])
                with patch.object(agent, '_uses_openai_responses', return_value=True), \
                        patch.object(agent, '_pinned_targets', side_effect=lambda url, _h: ([url], {})), \
                        patch.object(agent, '_validate_configured_provider'), \
                        patch.object(agent.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                            transport=httpx.MockTransport(
                                lambda req, it=replies: httpx.Response(200, stream=httpx.ByteStream(next(it)))
                            ), **kw)):
                    res = self.ask(sid, 1, 'create a note', scope='workspace', lang='en')
                self.assertEqual(res.status_code, 200, res.text)
                body = res.json()
                self.assertNotIn('reasoning', [step['tool'] for step in body['steps']])
                self.assertNotIn(marker, json.dumps(body['steps']))
                _meta, stored_msgs, _titles = store.get_session(*self.identity, sid)
                assistant = [msg for msg in stored_msgs if msg['role'] == 'assistant'][-1]
                self.assertNotIn('reasoning', [step['tool'] for step in assistant['response']['steps']])
                self.assertNotIn(marker, json.dumps(assistant['response']['steps']))
                detail = self.client.get(self.base + '/' + sid)
                self.assertEqual(detail.status_code, 200, detail.text)
                self.assertNotIn(marker, detail.text)
        # Successful non-proposal control retains its reasoning summary.
        ok_sid = self.create()
        ok_second = json.dumps({
            'status': 'completed',
            'output': [{
                'type': 'message', 'id': 'msg_ok', 'role': 'assistant', 'status': 'completed',
                'content': [{'type': 'output_text', 'text': 'Listed your notes.'}],
            }],
        }).encode()
        ok_first = json.dumps({
            'status': 'completed',
            'output': [
                {
                    'type': 'reasoning', 'id': 'rs_ok',
                    'summary': [{'type': 'summary_text', 'text': 'Checked visible note titles.'}],
                },
                {
                    'type': 'function_call', 'id': 'fc_ok', 'call_id': 'c_ok',
                    'status': 'completed', 'name': 'list_notes',
                    'arguments': '{"limit":1,"query":null}',
                },
            ],
        }).encode()
        ok_replies = iter([ok_first, ok_second])
        with patch.object(agent, '_uses_openai_responses', return_value=True), \
                patch.object(agent, '_pinned_targets', side_effect=lambda url, _h: ([url], {})), \
                patch.object(agent, '_validate_configured_provider'), \
                patch.object(agent.httpx, 'AsyncClient', side_effect=lambda **kw: client(
                    transport=httpx.MockTransport(
                        lambda req, it=ok_replies: httpx.Response(200, stream=httpx.ByteStream(next(it)))
                    ), **kw)):
            ok_res = self.ask(ok_sid, 1, 'list my notes', scope='workspace', lang='en')
        self.assertEqual(ok_res.status_code, 200, ok_res.text)
        self.assertIn('reasoning', [step['tool'] for step in ok_res.json()['steps']])

    def test_search_and_list_targets_require_contiguous_prompt_fragment_across_persistence(self):
        long_prompt = ' '.join(f'a{i}' for i in range(16))
        cases = [
            (long_prompt, long_prompt + ' private draft', None),
            ('alpha', 'alpha X Y Z', None),
            ('2026으로 시작하는 문서', '2026', '2026'),
        ]
        for prompt, query, expected in cases:
            sid = self.create()
            first = {
                'tool_calls': [
                    {'call_id': 'c1', 'name': 'search_notes',
                     'arguments': json.dumps({'query': query, 'mode': 'keyword'})},
                    {'call_id': 'c2', 'name': 'list_notes',
                     'arguments': json.dumps({'query': query, 'limit': 1})},
                ],
                'assistant_message': {'role': 'assistant'},
            }
            with patch.object(agent, '_completion_turn', side_effect=[first, {'text': 'answer'}]):
                res = self.ask(sid, 1, prompt, lang='en')
            self.assertEqual(res.status_code, 200, res.text)
            body = res.json()
            steps = body['steps']
            for tool in ('search_notes', 'list_notes'):
                step = next(s for s in steps if s['tool'] == tool)
                if expected is None:
                    self.assertNotIn('target', step)
                else:
                    self.assertEqual(step.get('target'), expected)
            meta, stored_msgs, _titles = store.get_session(*self.identity, sid)
            assistant = [msg for msg in stored_msgs if msg['role'] == 'assistant'][-1]
            redis_steps = assistant['response']['steps']
            detail = self.client.get(self.base + '/' + sid)
            self.assertEqual(detail.status_code, 200, detail.text)
            detail_assistant = [
                msg for msg in detail.json()['messages'] if msg['role'] == 'assistant'
            ][-1]
            detail_steps = detail_assistant['response']['steps']
            for view in (redis_steps, detail_steps):
                for tool in ('search_notes', 'list_notes'):
                    step = next(s for s in view if s['tool'] == tool)
                    if expected is None:
                        self.assertNotIn('target', step)
                    else:
                        self.assertEqual(step.get('target'), expected)

    def test_stream_direct_and_fallback_events_are_real(self):
        with patch.object(agent, '_call_external_llm', return_value='hi'):
            res = self.client.post(
                '/api/agent/run',
                json={'scope': 'chat', 'prompt': 'hello', 'lang': 'en'},
                headers={'Accept': 'application/x-ndjson'},
            )
        self.assertEqual(res.status_code, 200, res.text)
        events = self._stream_events(res)
        self.assertEqual(events[0], {'type': 'status', 'stage': 'preparing'})
        self.assertTrue(any(e == {'type': 'status', 'stage': 'generating'} for e in events))
        self.assertFalse(any(e.get('type') == 'step_start' for e in events))
        self.assertEqual(events[-1]['type'], 'done')
        self.assertEqual(events[-1]['result']['answer'], 'hi')

        with self.db() as c:
            c.execute("UPDATE notes SET body=%s WHERE id=%s", ('- [ ] Task One', self.nid))
        res2 = self.client.post(
            '/api/agent/run',
            json={'scope': 'workspace', 'prompt': 'tasks', 'action': 'extract_tasks', 'lang': 'en'},
            headers={'Accept': 'application/x-ndjson'},
        )
        self.assertEqual(res2.status_code, 200, res2.text)
        events2 = self._stream_events(res2)
        search_start = next(
            e for e in events2 if e.get('type') == 'step_start' and e['step']['tool'] == 'hybrid_search'
        )
        search_end = next(
            e for e in events2 if e.get('type') == 'step_end' and e['id'] == search_start['id']
        )
        self.assertEqual(search_end['step']['tool'], 'hybrid_search')
        task_start = next(
            e for e in events2 if e.get('type') == 'step_start' and e['step']['tool'] == 'extract_tasks'
        )
        task_end = next(
            e for e in events2 if e.get('type') == 'step_end' and e['id'] == task_start['id']
        )
        self.assertEqual(task_end['step']['status'], 'done')
        self.assertIn('1', task_end['step']['detail'])
        self.assertFalse(any(
            e.get('type') == 'step_start' and e['step']['tool'] == 'llm_synthesis'
            for e in events2
        ))
        self.assertEqual(events2[-1]['type'], 'done')

        with patch.object(agent, '_completion_turn',
                          side_effect=agent.ToolUnsupported('tools_unsupported')), \
                patch.object(agent, '_call_external_llm', return_value='fallback ok'), \
                patch.object(agent.read_service, 'search_notes', return_value=[]):
            res3 = self.client.post(
                '/api/agent/run',
                json={'scope': 'workspace', 'prompt': 'beta', 'lang': 'en'},
                headers={'Accept': 'application/x-ndjson'},
            )
        self.assertEqual(res3.status_code, 200, res3.text)
        events3 = self._stream_events(res3)
        self.assertTrue(any(e == {'type': 'status', 'stage': 'searching'} for e in events3))
        fb_start = next(
            e for e in events3 if e.get('type') == 'step_start' and e['step']['tool'] == 'hybrid_search'
        )
        fb_end = next(
            e for e in events3 if e.get('type') == 'step_end' and e['id'] == fb_start['id']
        )
        self.assertEqual(fb_end['step']['status'], 'done')
        self.assertIn('citation', fb_end['step']['detail'])
        self.assertFalse(any(
            e.get('type') == 'step_start' and e['step']['tool'] in ('llm_synthesis', 'llm_fallback')
            for e in events3
        ))
        self.assertEqual(events3[-1]['type'], 'done')
        self.assertEqual(events3[-1]['result']['answer'], 'fallback ok')

    def test_template_read_tool_step_and_membership_replay_without_note_sources(self):
        from app import note_template_store
        tid = str(uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO note_templates(workspace_id,id,name,title_pattern,body,
                                              icon,cover,properties,created_by)
                   VALUES(%s,%s,'Session Template','','','','','{}'::jsonb,%s)""",
                (DEFAULT, tid, self.uid),
            )
        sid = self.create()
        call = dict(tool_calls=[dict(
            call_id='tpl-1', name='list_note_templates',
            arguments=json.dumps(dict(offset=None, limit=None)),
        )], assistant_message={'role': 'assistant'})
        with patch.object(agent, '_completion_turn', side_effect=[call, dict(text='listed')]) as turn:
            res = self.ask(sid, 1, 'list templates', lang='en')
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body['answer'], 'listed')
        step = next(step for step in body['steps'] if step['tool'] == 'list_note_templates')
        self.assertEqual(step['kind'], 'list')
        self.assertEqual(step['label'], 'List templates')
        self.assertNotIn(tid, json.dumps(body))
        self.assertNotIn(tid, store.get_session_meta(self.uid, DEFAULT, sid)[1])
        # Chat replay validation still requires live membership even when the
        # turn contains no note source IDs.
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                      (DEFAULT, self.uid))
        try:
            scope = AccessScope(Principal(self.uid, DEFAULT))
            with self.db() as c:
                with self.assertRaises(HTTPException) as denied:
                    agent._validate_turn_authorization(scope, c, {
                        'scope': 'workspace', 'sources': [], 'anchor_note_id': None,
                        'graph_seed_id': None, 'graph_frozen_ids': None,
                        'desktop': False, 'config_id': None, 'citations': [],
                        'suggested_links': [], 'tasks': [],
                    })
            self.assertIn(denied.exception.status_code, (403, 409))
        finally:
            with self.db() as c:
                c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer') ON CONFLICT DO NOTHING",
                          (DEFAULT, self.uid))
