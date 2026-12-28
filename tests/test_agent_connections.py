"""Connection checks use synthetic content and a loopback Chat Completions server."""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch, MagicMock
from contextlib import nullcontext
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from cryptography.fernet import Fernet
from app import agent_api as agent


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.last = payload
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        if self.headers.get('Authorization') != 'Bearer fixture':
            self.send_error(401)
            return
        self.send_response(200)
        self.end_headers()
        reply = 'wrong answer' if payload['model'] == 'bad' else 'ORBIT-42'
        reason = {'partial':'length','empty':'','upper':'STOP','end':'eos'}.get(payload['model'],'stop')
        self.wfile.write(json.dumps({'choices': [{'message': {'content': reply},'finish_reason':reason}]}).encode())


class ConnectionTests(unittest.TestCase):
    def test_endpoint_policy(self):
        for url in ['http://example.invalid/v1', 'https://user:pass@example.invalid',
                    'https://example.invalid?key=value', 'http://localhost:5432']:
            with self.assertRaises(ValueError):
                agent.validate_agent_settings({'base_url': url})

    def test_encryption_and_endpoint_change(self):
        with patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()):
            encrypted = agent._prepare_key(None, 'https://example.invalid', 'fixture')
            self.assertTrue(encrypted.startswith('enc:v1:'))
            existing = {'api_key': encrypted, 'base_url': 'https://example.invalid'}
            self.assertEqual(agent._prepare_key(existing, existing['base_url'], None), encrypted)
            self.assertEqual(agent._prepare_key(existing, 'https://other.invalid', None), '')
            self.assertEqual(agent._prepare_key(existing, existing['base_url'], ''), '')

    def test_finish_reason_requires_a_confirmed_stop_for_replace(self):
        choice = {'message': {'content': 'Example'}}
        for reason in (False, 0, [], {}):
            with self.assertRaises(agent.ModelFailure):
                agent._choice_text(dict(choice, finish_reason=reason))
        for data in (choice, dict(choice, finish_reason=None), dict(choice, finish_reason='')):
            self.assertIsInstance(agent._choice_text(data), agent.UnconfirmedText)
        for reason in ('STOP', 'eos', 'end_turn'):
            self.assertIs(type(agent._choice_text(dict(choice, finish_reason=reason))), str)

    def test_probe_http_and_error_sanitization(self):
        with HTTPServer(('127.0.0.1', 0), Provider) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}/v1'
                with patch.object(agent, 'validate_agent_settings'), patch.dict(
                    os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()
                ):
                    cfg = {'base_url': url, 'model': 'fixture-model',
                           'api_key': agent._prepare_key(None, url, 'fixture')}
                    self.assertTrue(agent._probe(cfg)['ok'])
                    self.assertEqual(len(server.last['messages']), 2)
                    self.assertNotIn('fixture', str(server.last['messages']))
                    for alias in ('upper','empty','end'):
                        self.assertTrue(agent._probe({**cfg, 'model': alias})['ok'])
                    self.assertEqual(agent._probe({**cfg, 'model': 'partial'})['error'], 'incomplete')
                    self.assertEqual(agent._probe({**cfg, 'model': 'bad'})['error'], 'mismatch')
                    self.assertEqual(agent._probe({**cfg, 'api_key': ''}), {'ok': False, 'error': 'auth'})
            finally:
                server.shutdown()
                thread.join()


class AgentRouteTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        self.scope = MagicMock()
        self.scope.ids.return_value = []
        self.scope.principal.workspace_id = 'test'
        def user():
            return {'scope': self.scope}
        agent.register_agent_api(app, user, user)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.conn = MagicMock()
        self.cfg = {'enabled': True, 'base_url': 'https://example.invalid/v1',
                    'model': 'fixture', 'api_key': ''}
        self.conn.execute.return_value.fetchone.return_value = self.cfg
        self.conn.execute.return_value.fetchall.return_value = []
        for name in ['mutation', 'db']:
            mocked = patch.object(agent, name, return_value=nullcontext(self.conn))
            mocked.start()
            self.addCleanup(mocked.stop)

    def test_owner_only_probe_and_no_user_content(self):
        with patch.object(agent, '_call_external_llm', return_value='ORBIT-42') as call:
            self.scope.admin.side_effect = HTTPException(403)
            self.assertEqual(self.client.post('/api/agent/test', json=self.cfg).status_code, 403)
            call.assert_not_called()
            self.scope.admin.side_effect = None
            data = self.client.post('/api/agent/test', json={**self.cfg, 'prompt': 'private text'}).json()
            self.assertTrue(data['ok'])
            self.assertNotIn('private text', str(call.call_args))
            self.assertNotIn('api_key', data)

    def test_run_actions_and_draft_isolation(self):
        with patch.object(agent, '_call_external_llm', return_value='synthetic reply') as call, \
                patch.object(agent.read_service, 'search_notes') as search:
            self.scope.ids.return_value = ['other-page']
            for action in ['ask', 'summarize', 'draft', 'continue', 'improve', 'translate', 'expand', 'shorten']:
                data = self.client.post('/api/agent/run', json={
                    'action': action, 'lang': 'ko', 'scope': 'note', 'draft_body': 'sample text',
                }).json()
                self.assertEqual(data['mode'], 'llm_rag')
                self.assertEqual(data['answer'], 'synthetic reply')
                if action != 'ask':
                    self.assertEqual(data['insertable_markdown'], 'synthetic reply')
                if action == 'translate':
                    self.assertIn('English', call.call_args.args[1])
            search.assert_not_called()
            self.assertEqual(call.call_count, 8)

    def test_fallback_and_offline_mode(self):
        with patch.object(agent, '_call_external_llm', side_effect=agent.ModelFailure('timeout')) as call:
            payload = {'action': 'summarize', 'draft_body': 'sample text'}
            data = self.client.post('/api/agent/run', json=payload).json()
            self.assertEqual(data['mode'], 'local_rag')
            self.assertEqual(data['steps'][-1]['tool'], 'llm_fallback')
            self.cfg['enabled'] = False
            data = self.client.post('/api/agent/run', json=payload).json()
            self.assertEqual(data['mode'], 'local_rag')
            call.assert_called_once()

    def test_codex_is_personal_and_uses_no_api_key(self):
        self.cfg.update(base_url='codex://desktop', model='Codex (ChatGPT)')
        self.scope.principal.user_id = 'someone-else'
        with patch.object(agent.codex_bridge, 'request', return_value={'text': 'ORBIT-42'}) as call:
            self.assertEqual(self.client.post('/api/agent/test', json=self.cfg).status_code, 403)
            self.assertEqual(self.client.post('/api/agent/settings', json=self.cfg).status_code, 403)
            self.assertFalse(self.client.get('/api/agent/settings').json()['enabled'])
            self.assertEqual(self.client.post('/api/agent/run', json={'action': 'ask'}).json()['mode'], 'local_rag')
            call.assert_not_called()
            self.scope.principal.user_id = agent.codex_bridge.OWNER
            self.assertTrue(self.client.post('/api/agent/test', json=self.cfg).json()['ok'])
            self.assertEqual(self.client.post('/api/agent/run', json={'action': 'ask'}).json()['mode'], 'llm_rag')
            self.assertEqual(agent.validate_agent_settings({**self.cfg, 'api_key': 'ignored'})[-1], '')

    def test_chat_scope_includes_history_but_no_page_data(self):
        with patch.object(agent, '_call_external_llm', return_value='Reply') as call:
            res = self.client.post('/api/agent/run', json={
                'scope': 'chat', 'prompt': 'What was that name?', 'draft_body': 'private page',
                'draft_title': 'private title', 'history': [
                    {'role': 'user', 'content': 'The project is Aurora.'},
                    {'role': 'assistant', 'content': 'Understood.'},
                ],
            }).json()
            self.scope.ids.assert_not_called()
            self.assertIn('Aurora', call.call_args.args[2])
            self.assertNotIn('private', call.call_args.args[2])
            self.assertEqual(res['insertable_markdown'], 'Reply')
            self.assertEqual(res['citations'], [])
