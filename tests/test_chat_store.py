"""Offline store contract tests. Real Lua effects are exercised in test_chat_sessions_sql."""
import json
import os
import unittest
from unittest.mock import patch, Mock
from uuid import uuid4
from cryptography.fernet import Fernet
from app import chat_store as s


class ChatStore(unittest.TestCase):
    def setUp(self):
        self.ids = tuple(str(uuid4()) for _ in range(3))
        self.client = Mock()
        self.enterContext(patch.object(s, '_get_client', return_value=self.client))
        self.enterContext(patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()))

    def test_create_clock_and_limit(self):
        self.client.eval.return_value = [b'OK']
        with patch.object(s,'_now_ms',return_value=123):
            result = s.create_session(*self.ids[:2])
        self.assertEqual(result['rev'],1)
        self.assertEqual(self.client.eval.call_args.args[-3:],(123,2592000,50))
        self.client.eval.return_value = [b'ERR',b'session_limit']
        with self.assertRaises(s.ChatConflict):
            s.create_session(*self.ids[:2])

    def test_uuid(self):
        for value in ['*','../id',self.ids[0].replace('-',''),None]:
            with self.assertRaises(ValueError):
                s._canon_uuid(value)

    def test_lease_and_delete(self):
        self.client.set.return_value=False
        with self.assertRaises(s.ChatConflict):
            s.acquire_lease(*self.ids)
        self.assertEqual(self.client.set.call_args.kwargs,dict(nx=True,px=130000))
        self.client.eval.return_value=1
        self.assertTrue(s.delete_session(*self.ids))
        self.assertEqual(self.client.eval.call_args.args[:2],(s._LUA_DELETE,4))

    def test_safe_error(self):
        self.client.zrevrange.side_effect=OSError('private-address')
        with self.assertRaises(s.ChatStoreError) as exc:
            s.list_sessions(*self.ids[:2])
        response=s.http_for_store_error(exc.exception)
        self.assertEqual(response.status_code,503)
        self.assertEqual(response.detail,'chat_unavailable')

    def test_secret_and_tombstone(self):
        for token in ['sk-'+'x'*32,'Bearer '+'y'*32,'enc:v1:'+'z'*32]:
            self.assertNotIn(token,s._sanitize_text(token))
        data=dict(id='id',turn_id='tid',role='assistant',scope='chat',created_at='now',
                  source_ids=[self.ids[0]]*1000,content='secret')
        encoded,_=s._fit_message_json(data)
        self.assertFalse(json.loads(encoded)['replayable'])
        self.assertNotIn('secret',encoded)

    def test_step_projection_pressure(self):
        secret = 'sk-' + 'z' * 32
        res = {
            'action': 'ask', 'mode': 'llm_rag', 'source_truncated': True,
            'citations': [{'id': self.ids[0], 'title': 'T', 'heading': 'H', 'anchor': 'h',
                           'snippet': secret, 'revision': 1}],
            'steps': [
                {'tool': 'search_notes', 'label': 'Search', 'status': 'running', 'detail': secret,
                 'nested': {'x': 1}, 'duration_ms': 5},
                {'tool': 'legacy_tool', 'label': 'Old', 'status': 'done', 'detail': 'ok'},
                {'tool': 'reasoning', 'label': 'Reasoning', 'status': 'done', 'detail': '',
                 'summary': 'Checked dates.'},
            ],
        }
        summary = s._compact_response_summary(res)
        self.assertEqual(set(summary), {'action', 'mode', 'source_truncated', 'citations', 'steps'})
        self.assertNotIn(secret, json.dumps(summary))
        self.assertEqual(summary['steps'][0]['status'], 'running')
        self.assertEqual(summary['steps'][0]['duration_ms'], 5)
        self.assertEqual(summary['steps'][1]['tool'], 'unknown_tool')
        self.assertEqual(summary['steps'][2]['summary'], 'Checked dates.')
        self.assertNotIn('nested', json.dumps(summary))
        # Historical four-field messages still fit and preserve fields.
        hist = {'id': 'id', 'turn_id': 'tid', 'role': 'assistant', 'scope': 'workspace',
                'created_at': 'now', 'source_ids': [self.ids[0]], 'content': 'answer',
                'response': {'action': 'ask', 'mode': 'local_rag', 'source_truncated': False,
                             'citations': [], 'steps': [
                                 {'tool': 'search_notes', 'label': 'Search', 'status': 'done', 'detail': '1'}]}}
        encoded, tomb = s._fit_message_json(hist)
        self.assertFalse(tomb)
        self.assertEqual(json.loads(encoded)['response']['steps'][0]['tool'], 'search_notes')
        # Projection pressure strips summary/target before reducing rows and keeps terminal outcome.
        steps = []
        for i in range(20):
            steps.append({
                'tool': 'search_notes', 'label': '검색' * 20, 'status': 'done',
                'detail': '가' * 100, 'target': 'q' * 70, 'duration_ms': i,
                **({'summary': 'Checked dates.'} if i == 0 else {}),
            })
        steps.append({'tool': 'reasoning', 'label': 'R', 'status': 'done', 'detail': '',
                      'summary': 'Checked dates.'})
        steps.append({'tool': 'llm_synthesis', 'label': '합성' * 20, 'status': 'done',
                      'detail': 'done', 'duration_ms': 9})
        pressure = {
            'id': 'id', 'turn_id': 'tid', 'role': 'assistant', 'scope': 'workspace',
            'created_at': 'now', 'anchor_note_id': None, 'source_ids': [self.ids[0]],
            'config_id': None, 'replayable': True, 'content': 'x' * 28000,
            'response': {'action': 'ask', 'mode': 'llm_rag', 'source_truncated': True,
                         'citations': [], 'steps': steps},
        }
        encoded, tomb = s._fit_message_json(pressure)
        self.assertFalse(tomb)
        parsed = json.loads(encoded)
        self.assertLessEqual(len(encoded.encode()), s.MAX_MESSAGE_BYTES)
        self.assertEqual(parsed['source_ids'], [self.ids[0]])
        self.assertEqual(parsed['content'], 'x' * 28000)
        self.assertEqual(parsed['response']['steps'][-1]['tool'], 'llm_synthesis')
        for row in parsed['response']['steps']:
            self.assertNotIn('summary', row)
            self.assertNotIn('target', row)
        # A near-limit message keeps content when only trace optional text must be dropped.
        tight = dict(pressure)
        tight['content'] = 'x' * 32300
        tight['response'] = dict(pressure['response'], source_truncated=False)
        tight['response']['steps'] = [{
            'tool': 'reasoning', 'label': 'R', 'status': 'done', 'detail': '',
            'summary': 'Checked dates.', 'target': 'q' * 70,
        }, {
            'tool': 'llm_synthesis', 'label': 'S', 'status': 'done', 'detail': 'done', 'duration_ms': 1,
        }]
        encoded, tomb = s._fit_message_json(tight)
        self.assertFalse(tomb)
        parsed = json.loads(encoded)
        self.assertLessEqual(len(encoded.encode()), s.MAX_MESSAGE_BYTES)
        self.assertEqual(parsed['content'], 'x' * 32300)
        self.assertEqual(parsed['response']['steps'][-1]['tool'], 'llm_synthesis')
        self.assertNotIn('summary', json.dumps(parsed['response']['steps']))
        self.assertFalse(parsed['response']['source_truncated'])
        # Real content pressure still falls back to a non-replayable tombstone.
        huge = dict(pressure, content='secret ' + 'y' * 60000, source_ids=[self.ids[0]] * 1000)
        encoded, tomb = s._fit_message_json(huge)
        self.assertTrue(tomb)
        parsed = json.loads(encoded)
        self.assertFalse(parsed['replayable'])
        self.assertNotIn('secret', encoded)

    def test_escaped_byte_cap(self):
        encoded,_=s._fit_message_json(dict(content='"😀'*20000))
        self.assertLessEqual(len(encoded.encode()),32768)
    def test_authorized_historic_steps_are_sanitized_on_a_copy(self):
        from app import chat_api
        secret = 'sk-' + 'w' * 32
        user = {'id': 'u1', 'turn_id': 't1', 'role': 'user', 'content': 'question',
                'scope': 'workspace', 'created_at': 'now', 'source_ids': [self.ids[0]]}
        assistant = {
            'id': 'a1', 'turn_id': 't1', 'role': 'assistant', 'content': 'answer',
            'scope': 'workspace', 'created_at': 'now', 'source_ids': [self.ids[0]],
            'response': {
                'action': 'ask', 'mode': 'llm_rag', 'source_truncated': False,
                'citations': [], 'steps': [
                    {'tool': 'search_notes', 'label': 'Search', 'status': 'done',
                     'detail': secret, 'nested': {'bad': 1}, 'target': 'https://example.invalid'},
                ],
            },
        }
        shown = chat_api.filter_messages_for_display([user, assistant], {self.ids[0]})
        self.assertTrue(shown)
        steps = shown[1]['response']['steps']
        self.assertEqual(steps[0]['detail'], '[REDACTED]')
        self.assertNotIn('nested', steps[0])
        self.assertNotIn('target', steps[0])
        self.assertEqual(set(steps[0]), {'tool', 'label', 'status', 'detail', 'kind'})
        # Original sealed/historical dict is not mutated.
        self.assertIn('nested', assistant['response']['steps'][0])
        # Revoked pair is hidden unchanged and never exposes response steps.
        hidden = chat_api.filter_messages_for_display([user, assistant], set())
        self.assertTrue(all(m.get('unavailable') for m in hidden))
        self.assertNotIn('response', hidden[1])
        self.assertNotIn(secret, json.dumps(shown) + json.dumps(hidden))
