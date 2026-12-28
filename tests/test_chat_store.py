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

    def test_escaped_byte_cap(self):
        encoded,_=s._fit_message_json(dict(content='"😀'*20000))
        self.assertLessEqual(len(encoded.encode()),32768)
