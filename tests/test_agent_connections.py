"""Connection checks use synthetic content and a loopback Chat Completions server."""
import asyncio
import json
import os
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch, MagicMock, AsyncMock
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

    def do_GET(self):
        if self.path != '/v1/models' or self.headers.get('Authorization') != 'Bearer fixture':
            self.send_error(404 if self.path != '/v1/models' else 401)
            return
        self.send_response(200)
        self.end_headers()
        data = [{'id': 'fixture-model'}, {'id': 'text-embedding-3-small'}, {'id': 'beta-model'},
                {'id': 'beta-model'}, {'id': 7}, {'id': 'x' * 129}, 'bad']
        self.wfile.write(json.dumps({'object': 'list', 'data': data}).encode())


class ConnectionTests(unittest.TestCase):
    def test_endpoint_policy(self):
        for url in ['http://example.invalid/v1', 'https://user:pass@example.invalid',
                    'https://example.invalid?key=value', 'http://localhost:5432']:
            with self.assertRaises(ValueError):
                agent.validate_provider_settings({
                    'kind': 'custom', 'name': 'Team', 'base_url': url,
                    'expected_config_id': None,
                })
        for kind, url in [('ollama', 'http://localhost:1234/v1'),
                          ('lmstudio', 'http://localhost:11434/v1'),
                          ('gemini', 'https://example.invalid')]:
            with self.assertRaises(ValueError):
                agent.validate_provider_settings({
                    'kind': kind, 'base_url': url, 'expected_config_id': None,
                    **({'api_key': 'fixture'} if kind == 'gemini' else {}),
                })

    def test_server_key_failures_are_controlled(self):
        valid = Fernet.generate_key().decode()
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('AGENT_ENCRYPTION_KEY', None)
            draft = {'kind': 'custom', 'base_url': 'https://example.invalid',
                     'api_key': 'fixture', 'provider_id': None}
            for call in (lambda: agent._cipher(),
                         lambda: agent._draft_key(dict(draft), None)):
                with self.assertRaises(agent.HTTPException) as exc:
                    call()
                self.assertEqual(exc.exception.status_code, 503)
                self.assertEqual(exc.exception.detail, 'agent_encryption_key_unavailable')
            self.assertEqual(agent._draft_key({**draft, 'api_key': ''}, None), '')
            self.assertEqual(agent._auth_headers({'api_key': ''}), {})
        bad_keys = ['', '   ', 'not-base64', 'A' * 44,
                    __import__('base64').urlsafe_b64encode(b'x' * 31).decode()]
        for bad in bad_keys:
            with patch.dict(os.environ, AGENT_ENCRYPTION_KEY=bad):
                with self.assertRaises(agent.HTTPException) as exc:
                    agent._cipher()
                self.assertEqual(exc.exception.status_code, 503)
                self.assertEqual(exc.exception.detail, 'agent_encryption_key_unavailable')
        with patch.dict(os.environ, AGENT_ENCRYPTION_KEY=valid):
            encrypted = 'enc:v1:' + agent._cipher().encrypt(b'fixture').decode()
            self.assertEqual(agent._auth_headers({'api_key': encrypted})['Authorization'],
                             'Bearer fixture')
            with self.assertRaises(agent.HTTPException) as exc:
                agent._auth_headers({'api_key': 'plaintext-key'})
            self.assertEqual(exc.exception.detail, 'agent_credential_unreadable')
            with patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()):
                with self.assertRaises(agent.HTTPException) as exc:
                    agent._auth_headers({'api_key': encrypted})
                self.assertEqual(exc.exception.status_code, 503)
                self.assertEqual(exc.exception.detail, 'agent_credential_unreadable')

    def test_encryption_and_endpoint_change(self):
        with patch.dict(os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()):
            encrypted = 'enc:v1:' + agent._cipher().encrypt(b'fixture').decode()
            self.assertTrue(encrypted.startswith('enc:v1:'))
            existing = {
                'provider_id': '00000000-0000-0000-0000-000000000021',
                'kind': 'custom', 'base_url': 'https://example.invalid', 'api_key': encrypted,
            }
            same = {
                'kind': 'custom', 'provider_id': existing['provider_id'],
                'base_url': existing['base_url'], 'api_key': None,
            }
            self.assertEqual(agent._draft_key(same, existing), encrypted)
            self.assertRaises(ValueError, agent._draft_key,
                              {**same, 'base_url': 'https://other.invalid'}, existing)
            self.assertEqual(agent._draft_key({**same, 'api_key': ''}, existing), '')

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
                with patch.object(agent, '_normalize_base_url'), patch.dict(
                    os.environ, AGENT_ENCRYPTION_KEY=Fernet.generate_key().decode()
                ):
                    cfg = {'base_url': url, 'model': 'fixture-model',
                           'api_key': 'enc:v1:' + agent._cipher().encrypt(b'fixture').decode()}
                    self.assertEqual(agent._call_external_llm(cfg, 'system', 'user'), 'ORBIT-42')
                    self.assertEqual(len(server.last['messages']), 2)
                    self.assertNotIn('fixture', str(server.last['messages']))
                    for alias in ('upper','empty','end'):
                        self.assertEqual(agent._call_external_llm({**cfg, 'model': alias}, 's', 'u'), 'ORBIT-42')
                    with self.assertRaises(agent.ModelFailure) as exc:
                        agent._call_external_llm({**cfg, 'model': 'partial'}, 's', 'u')
                    self.assertEqual(str(exc.exception), 'incomplete')
                    self.assertEqual(agent._call_external_llm({**cfg, 'model': 'bad'}, 's', 'u'), 'wrong answer')
                    with self.assertRaises(agent.ModelFailure) as exc:
                        agent._call_external_llm({**cfg, 'api_key': ''}, 's', 'u')
                    self.assertEqual(str(exc.exception), 'auth')
                    self.assertEqual([i['id'] for i in agent._discover_catalog(cfg)], ['fixture-model', 'beta-model'])
                    self.assertRaises(agent.ModelFailure, agent._discover_catalog, {**cfg, 'api_key': ''})
                    self.assertNotIn('reasoning_effort', server.last)
                    self.assertEqual(agent._call_external_llm({**cfg, 'reasoning_effort': 'high'}, 's', 'u'), 'ORBIT-42')
                    self.assertEqual(server.last['reasoning_effort'], 'high')
            finally:
                server.shutdown()
                thread.join()

    def test_catalog_normalization_explicit_efforts_and_cap_order(self):
        transport_items = [
            {'id': 'a-zeta', 'efforts': ['high', 'low', 'low'], 'default_effort': 'high'},
            {'id': 'a-conflict', 'efforts': ['low']},
            {'id': 'a-conflict', 'efforts': ['high']},
            {'id': 'a-plain'},
            {'id': 'a-bad-effort', 'efforts': ['turbo', 'medium'], 'default_effort': 'turbo'},
            {'id': 'a-snap-2026-01-01'},
        ] + [{'id': f'model-{i:03d}'} for i in range(70)]
        cfg = {'kind': 'custom', 'base_url': 'https://example.invalid/v1', 'api_key': ''}
        with patch.object(agent, '_list_models', AsyncMock(return_value=transport_items)):
            items = agent._discover_catalog(cfg)
            by_id = {item['id']: item for item in items}
            self.assertEqual(len(items), 60)
            self.assertEqual(by_id['a-zeta']['efforts'], ['low', 'high'])
            self.assertEqual(by_id['a-zeta']['default_effort'], 'high')
            self.assertEqual(by_id['a-conflict']['efforts'], [])
            self.assertIsNone(by_id['a-conflict']['default_effort'])
            self.assertEqual(by_id['a-plain']['efforts'], [])
            self.assertEqual(by_id['a-bad-effort']['efforts'], ['medium'])
            self.assertIsNone(by_id['a-bad-effort']['default_effort'])
            # A previously saved model outside the alphabetical first 60 is retained first.
            saved_cfg = {**cfg, 'model': 'model-069'}
            saved = agent._discover_catalog(saved_cfg)
            self.assertEqual(len(saved), 60)
            self.assertEqual(saved[0]['id'], 'model-069')
            self.assertIn('model-069', [i['id'] for i in saved])
            self.assertNotIn('model-059', [i['id'] for i in saved])
        # OpenAI built-in catalog uses the conservative table and omits specialized variants.
        openai_items = [
            {'id': 'gpt-5.4'}, {'id': 'gpt-5.1'}, {'id': 'gpt-5.5'}, {'id': 'gpt-6.2-sol'},
            {'id': 'gpt-5-pro'}, {'id': 'gpt-5.4-pro'}, {'id': 'gpt-5.4-2026-01-15'},
            {'id': 'gpt-5-chat-latest'}, {'id': 'gpt-5-search-api'}, {'id': 'gpt-realtime'},
            {'id': 'gpt-audio'}, {'id': 'o1-mini'}, {'id': 'o1-preview'}, {'id': 'o3-deep-research'},
        ]
        oc = {'kind': 'openai', 'base_url': agent.OPENAI_URL, 'api_key': ''}
        with patch.object(agent, '_list_models', AsyncMock(return_value=openai_items)):
            items = agent._discover_catalog(oc)
        ids = {i['id'] for i in items}
        for excluded in ('gpt-5-chat-latest', 'gpt-5-search-api', 'gpt-realtime',
                         'gpt-audio', 'o1-mini', 'o1-preview', 'o3-deep-research'):
            self.assertNotIn(excluded, ids)
        by_id = {i['id']: i for i in items}
        self.assertEqual(by_id['gpt-5.4']['efforts'], ['low', 'medium', 'high', 'xhigh'])
        self.assertIsNone(by_id['gpt-5.4']['default_effort'])
        self.assertEqual(by_id['gpt-5.1']['efforts'], ['low', 'medium', 'high'])
        self.assertIsNone(by_id['gpt-5.1']['default_effort'])
        self.assertEqual(by_id['gpt-5.5']['default_effort'], 'medium')
        self.assertEqual(by_id['gpt-6.2-sol']['efforts'], ['low', 'medium', 'high', 'xhigh', 'max'])
        self.assertIsNone(by_id['gpt-6.2-sol']['default_effort'])
        self.assertEqual(by_id['gpt-5-pro']['efforts'], ['high'])
        self.assertEqual(by_id['gpt-5.4-pro']['efforts'], ['medium', 'high', 'xhigh'])
        self.assertEqual(by_id['gpt-5.4-pro']['default_effort'], 'medium')
        self.assertEqual(by_id['gpt-5.4-2026-01-15']['efforts'], ['low', 'medium', 'high', 'xhigh'])

    def test_select_model_null_stale_effort_and_custom_eligibility(self):
        cfg = {'kind': 'custom', 'name': 'Team', 'base_url': 'https://example.invalid/v1',
               'api_key': '', 'model': 'a-zeta', 'reasoning_effort': None,
               'config_id': '00000000-0000-0000-0000-000000000012'}
        items = [
            {'id': 'a-zeta', 'label': 'a-zeta', 'efforts': ['low', 'high'], 'default_effort': None},
            {'id': 'a-plain', 'label': 'a-plain', 'efforts': [], 'default_effort': None},
        ]
        with patch.object(agent, '_discover_catalog', return_value=items):
            sel = agent._select_model({'model': 'a-zeta', 'reasoning_effort': 'high'}, dict(cfg))
            self.assertEqual((sel['model'], sel['reasoning_effort']), ('a-zeta', 'high'))
            reset = agent._select_model({'model': 'a-zeta', 'reasoning_effort': None}, dict(cfg))
            self.assertEqual((reset['model'], reset['reasoning_effort']), ('a-zeta', None))
            with self.assertRaises(HTTPException) as exc:
                agent._select_model({'model': 'a-zeta', 'reasoning_effort': 'medium'}, dict(cfg))
            self.assertEqual(exc.exception.status_code, 409)
            with self.assertRaises(HTTPException) as exc:
                agent._select_model({'model': 'unlisted'}, dict(cfg))
            self.assertEqual(exc.exception.status_code, 409)
            with self.assertRaises(HTTPException) as exc:
                agent._select_model({'model': 'a-plain', 'reasoning_effort': 'high'}, dict(cfg))
            self.assertEqual(exc.exception.status_code, 409)
            saved_cfg = dict(cfg, reasoning_effort='high')
            same = agent._select_model({}, saved_cfg)
            self.assertEqual(same['reasoning_effort'], 'high')
            changed = agent._select_model({'model': 'a-plain'}, saved_cfg)
            self.assertIsNone(changed['reasoning_effort'])
            with self.assertRaises(HTTPException) as exc:
                agent._select_model({'expected_config_id': '00000000-0000-0000-0000-000000000099'}, saved_cfg)
            self.assertEqual(exc.exception.status_code, 409)

    def test_responses_effort_forwarded_and_null_omitted(self):
        cfg = {'kind': 'openai', 'base_url': agent.OPENAI_URL, 'model': 'gpt-5.4',
               'api_key': '', 'reasoning_effort': 'xhigh'}
        with patch.object(agent, '_validate_configured_provider'), \
                patch.object(agent, '_auth_headers', return_value={}), \
                patch.object(agent, '_responses_turn', return_value={'text': 'ok', 'output': []}) as turn:
            self.assertEqual(agent._call_external_llm(cfg, 's', 'u'), 'ok')
            self.assertEqual(turn.call_args.args[2]['reasoning'], {'effort': 'xhigh'})
            self.assertEqual(turn.call_args.args[2]['store'], False)
            agent._call_external_llm({**cfg, 'reasoning_effort': None}, 's', 'u')
            self.assertNotIn('reasoning', turn.call_args.args[2])

    def test_model_listing_pins_public_endpoints(self):
        private = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.0.0.8', 443))]
        with patch.object(asyncio.BaseEventLoop, 'getaddrinfo', AsyncMock(return_value=private)):
            with self.assertRaises(agent.ModelFailure):
                asyncio.run(agent._list_models('https://models.invalid/v1', {}))
            cfg = {'enabled': True, 'base_url': 'https://models.invalid/v1', 'model': 'm', 'api_key': ''}
            self.assertRaises(agent.ModelFailure, agent._discover_catalog, cfg)


class RouteResult:
    def __init__(self, row=None, rows=None):
        self.row = row
        self.rows = list(rows) if rows is not None else ([] if row is None else [row])

    def fetchone(self):
        return self.row

    def fetchall(self):
        return list(self.rows)

    def __iter__(self):
        return iter(self.rows)


class RouteConn:
    def __init__(self, test):
        self.t = test

    def execute(self, sql, args=None):
        s = ' '.join(sql.lower().split())
        args = args or ()
        t = self.t
        if 'from user_agent_providers p left join user_agent_settings s' in s:
            rows = []
            for p in t.providers:
                active = bool(t.settings and p['provider_id'] == t.settings['provider_id'])
                rows.append({
                    'provider_id': p['provider_id'], 'provider_rev': p['provider_rev'],
                    'kind': p['kind'], 'name': p['name'], 'base_url': p['base_url'],
                    'has_api_key': bool(p.get('api_key')),
                    'selected_provider_id': p['provider_id'] if active else None,
                    'model': t.settings.get('model') if active else None,
                    'reasoning_effort': t.settings.get('reasoning_effort') if active else None,
                    'config_id': t.settings.get('config_id') if active else None,
                })
            return RouteResult(rows=rows)
        if 'from user_agent_settings s join user_agent_providers p' in s:
            if t.absent or not t.settings:
                return RouteResult()
            provider = next((p for p in t.providers if p['provider_id'] == t.settings['provider_id']), None)
            if not provider:
                return RouteResult()
            row = dict(provider)
            row['model'] = t.settings.get('model')
            row['reasoning_effort'] = t.settings.get('reasoning_effort')
            row['config_id'] = t.settings.get('config_id')
            if 'has_api_key' in s:
                row['has_api_key'] = bool(provider.get('api_key'))
                row.pop('api_key', None)
            return RouteResult(row=row)
        if ('select config_id, provider_id, model' in s
                and 'from user_agent_settings where user_id=%s' in s
                and 'for update' not in s):
            if t.absent or not t.settings:
                return RouteResult()
            return RouteResult(row={
                'config_id': t.settings['config_id'],
                'provider_id': t.settings['provider_id'],
                'model': t.settings.get('model'),
                'reasoning_effort': t.settings.get('reasoning_effort'),
            })
        if 'select config_id from user_agent_settings where user_id=%s' in s:
            if t.absent or not t.settings:
                return RouteResult()
            return RouteResult(row={'config_id': t.settings['config_id']})
        if 'from user_agent_providers where user_id=%s order by lower(name), provider_id' in s:
            return RouteResult(rows=[dict(p) for p in t.providers])
        if 'select provider_id, provider_rev, kind, base_url from user_agent_providers where user_id=%s' in s:
            return RouteResult(rows=[dict(p) for p in t.providers])
        if 'from user_agent_providers where user_id=%s and provider_id=%s' in s:
            pid = args[1] if len(args) > 1 else None
            row = next((p for p in t.providers if p['provider_id'] == pid), None)
            return RouteResult(row=dict(row) if row else None)
        return RouteResult()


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
        self.conn = RouteConn(self)
        self.cfg = {
            'enabled': True, 'kind': 'custom', 'name': 'Team',
            'provider_id': '00000000-0000-0000-0000-000000000021',
            'provider_rev': '00000000-0000-0000-0000-000000000031',
            'base_url': 'https://example.invalid/v1', 'api_key': '',
            'model': 'fixture', 'reasoning_effort': None,
            'config_id': '00000000-0000-0000-0000-000000000012',
        }
        self.providers = [self.cfg]
        self.settings = self.cfg
        self.absent = False
        for name in ['mutation', 'db']:
            mocked = patch.object(agent, name, return_value=nullcontext(self.conn))
            mocked.start()
            self.addCleanup(mocked.stop)
        self.items = [dict(id=i,label=i,efforts=[],default_effort=None) for i in ('alpha','fixture')]
        catalog = patch.object(agent, '_discover_catalog', return_value=self.items)
        self.discover = catalog.start()
        self.addCleanup(catalog.stop)

    @property
    def candidate(self):
        return {
            'kind': 'custom', 'name': 'Team', 'base_url': 'https://example.invalid/v1',
            'expected_config_id': self.cfg['config_id'],
        }

    def test_model_list_is_scoped_and_secret_free(self):
        self.cfg['api_key'] = 'enc:v1:secret'
        for _ in range(2):
            data = self.client.get('/api/agent/models').json()
            self.assertEqual(data['config_id'], self.cfg['config_id'])
            self.assertEqual(len(data['groups']), 1)
            group = data['groups'][0]
            self.assertEqual(group['provider_id'], self.cfg['provider_id'])
            self.assertEqual(group['provider_rev'], self.cfg['provider_rev'])
            self.assertEqual(group['name'], 'Team')
            self.assertEqual([i['id'] for i in group['items']], ['fixture', 'alpha'])
            self.assertIsNone(group['error'])
            self.assertNotIn('secret', json.dumps(data))
        self.assertEqual(self.discover.call_count, 2)
        self.scope.member.assert_called()
        self.cfg.update(base_url='codex://desktop', kind='codex', api_key='')
        self.scope.principal.user_id = 'other'
        self.assertEqual(self.client.get('/api/agent/models').json(),
                         {'config_id': None, 'groups': []})

    def test_run_honors_verified_model_choice(self):
        with patch.object(agent, '_call_external_llm', return_value='synthetic reply') as call:
            body = {'action': 'summarize', 'draft_body': 'sample text'}
            data = self.client.post('/api/agent/run', json={**body, 'engine': 'local'}).json()
            self.assertEqual(data['mode'], 'local_rag')
            call.assert_not_called()
            data = self.client.post('/api/agent/run', json={**body, 'engine': 'llm', 'model': 'alpha'}).json()
            self.assertEqual(data['mode'], 'llm_rag')
            self.assertEqual(call.call_args.args[0]['model'], 'alpha')
            self.assertEqual(call.call_args.args[0]['base_url'], self.cfg['base_url'])
            self.assertEqual(self.cfg['model'], 'fixture')
            res = self.client.post('/api/agent/run', json={**body, 'model': 'unlisted'})
            self.assertEqual(res.status_code, 409)
            self.client.post('/api/agent/run', json={**body, 'model': 'fixture'})
            self.assertEqual(call.call_args.args[0]['model'], 'fixture')
            with self.assertRaises(ValueError):
                self.client.post('/api/agent/run', json={**body, 'engine': 'remote'})
            with self.assertRaises(ValueError):
                self.client.post('/api/agent/run', json={**body, 'model': ['alpha']})
            with self.assertRaises(ValueError):
                self.client.post('/api/agent/run', json={**body, 'provider_id': self.cfg['provider_id']})
            self.absent = True
            self.assertEqual(self.client.post('/api/agent/run', json={**body, 'model': 'alpha'}).status_code, 409)
            self.assertEqual(call.call_count, 2)

    def test_codex_choice_cannot_be_widened(self):
        self.cfg.update(base_url='codex://desktop', kind='codex', api_key='', model='fixture')
        self.scope.principal.user_id = agent.codex_bridge.OWNER
        with patch.object(agent, '_list_models') as listing, \
                patch.object(agent.codex_bridge, 'request', return_value={'text': 'ok'}) as call:
            data = self.client.get('/api/agent/models').json()
            self.assertEqual([i['id'] for i in data['groups'][0]['items']], ['fixture', 'alpha'])
            res = self.client.post('/api/agent/run', json={'action': 'ask', 'model': 'gpt-other'})
            self.assertEqual(res.status_code, 409)
            listing.assert_not_called()
            call.assert_not_called()

    def test_member_probe_and_no_user_content(self):
        with patch.object(agent, '_call_external_llm', return_value='ORBIT-42') as call:
            self.scope.member.side_effect = HTTPException(403)
            self.assertEqual(self.client.post('/api/agent/test', json=self.candidate).status_code, 403)
            call.assert_not_called()
            self.scope.member.side_effect = None
            with self.assertRaises(ValueError):
                self.client.post('/api/agent/test', json={**self.candidate, 'prompt': 'private text'})
            data = self.client.post('/api/agent/test', json=self.candidate).json()
            self.assertTrue(data['ok'])
            call.assert_not_called()
            self.assertEqual(data['model_count'],2)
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
            self.absent = True
            data = self.client.post('/api/agent/run', json=payload).json()
            self.assertEqual(data['mode'], 'local_rag')
            call.assert_called_once()

    def test_codex_is_personal_and_uses_no_api_key(self):
        self.cfg.update(base_url='codex://desktop', kind='codex', api_key='', model='fixture')
        self.scope.principal.user_id = 'someone-else'
        codex_draft = {'kind': 'codex', 'expected_config_id': self.cfg['config_id']}
        with patch.object(agent.codex_bridge, 'request', return_value={'text': 'ORBIT-42'}) as call:
            self.assertEqual(self.client.post('/api/agent/test', json=codex_draft).status_code, 403)
            self.assertEqual(self.client.post('/api/agent/settings', json=codex_draft).status_code, 403)
            self.assertFalse(self.client.get('/api/agent/settings').json()['enabled'])
            self.assertEqual(self.client.post('/api/agent/run', json={'action': 'ask'}).json()['mode'], 'local_rag')
            call.assert_not_called()
            self.scope.principal.user_id = agent.codex_bridge.OWNER
            self.assertTrue(self.client.post('/api/agent/test', json=codex_draft).json()['ok'])
            call.assert_not_called()
            self.assertEqual(self.client.post('/api/agent/run', json={'action': 'ask'}).json()['mode'], 'llm_rag')
            self.assertRaises(ValueError, agent.validate_provider_settings, {**codex_draft, 'api_key': 'ignored'})

    def test_custom_non_https_rejected_for_non_owner(self):
        body = {
            'kind': 'custom', 'name': 'HTTP',
            'base_url': 'http://public.invalid/v1', 'expected_config_id': None,
        }
        for path in ('/api/agent/test', '/api/agent/models', '/api/agent/settings'):
            res = self.client.post(path, json=body)
            self.assertEqual(res.status_code, 403, (path, res.text))
        self.discover.assert_not_called()
        self.scope.principal.user_id = agent.codex_bridge.OWNER
        for path in ('/api/agent/test', '/api/agent/models', '/api/agent/settings'):
            with self.assertRaises(ValueError):
                self.client.post(path, json=body)
        self.discover.assert_not_called()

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
