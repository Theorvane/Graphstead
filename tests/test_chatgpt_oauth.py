"""Windows-only OAuth tests. No real accounts or external requests."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit, parse_qs
import urllib.request
import threading

if sys.platform == 'win32':
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
    import chatgpt_oauth as auth


@unittest.skipUnless(sys.platform == 'win32', 'Windows DPAPI connector')
class OAuthTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name)
        self.session = auth.Session(self.path)
        self.addCleanup(self.session.stop)
        with patch.object(auth.webbrowser, 'open', return_value=True) as browser:
            self.session.start()
        self.query = parse_qs(urlsplit(browser.call_args.args[0]).query)
        self.params = dict(state=self.query['state'], code=['sample'], client_id=['example'])
        self.tokens = dict(access_token='private-access', refresh_token='private-refresh',
                           scope=auth.SCOPE, id_token='example', token_type='Bearer', expires_in=3600)

    def test_loopback(self):
        self.assertEqual(self.query['client_id'], ['dynamic_agent_client'])
        self.assertEqual(self.query['code_challenge_method'], ['S256'])
        with patch.object(auth, 'exchange', return_value=self.tokens) as exchange, patch.object(auth, 'validate', return_value='subject'):
            thread = threading.Thread(target=self.session.server.handle_request)
            self.session.server.timeout = 3
            thread.start()
            with urllib.request.urlopen(self.session.uri + '?' + auth.urlencode(self.params, doseq=True), timeout=5) as reply:
                self.assertIn(b'Connected', reply.read())
            thread.join()
            self.assertEqual(exchange.call_args.kwargs['redirect_uri'], self.session.uri)
        self.assertNotIn(b'private-refresh', self.session.path.read_bytes())
        restored = auth.Session(self.path)
        self.assertEqual(restored.data['host'], self.session.data['host'])
        self.assertEqual(restored.data['refresh_token'], 'private-refresh')
        self.assertNotIn('private', json.dumps(restored.status()))

    def test_reject_invalid_callback(self):
        with patch.object(auth, 'exchange') as exchange:
            for change in [dict(state=['wrong']), dict(error=['access_denied']), dict(client_id=[])]:
                with self.assertRaises(ValueError):
                    self.session.finish(dict(self.params, **change))
            exchange.assert_not_called()

    def test_scope_and_identity(self):
        with self.assertRaises(ValueError):
            self.session.accept({}, dict(self.tokens, scope='openid'))
        self.session.save(dict(self.session.data, client_id='example', sub='original'))
        with patch.object(auth, 'exchange', return_value=self.tokens), patch.object(auth, 'validate', return_value='other'):
            with self.assertRaises(ValueError):
                self.session.finish(self.params)
        self.assertFalse(self.session.status()['connected'])

    def test_refresh_and_stream(self):
        self.session.accept(dict(self.session.data, client_id='example'), dict(self.tokens, expires_in=1))
        models = io.BytesIO(b'{"models":[{"slug":"example","visibility":"list"}]}')
        stream = io.BytesIO(b'data: {"type":"response.output_text.delta","delta":"ORBIT-42"}\n\ndata: {"type":"response.completed"}\n')
        with patch.object(auth, 'exchange', return_value=dict(self.tokens,refresh_token='rotated')), patch.object(auth, 'fetch', side_effect=[models, stream]) as fetch:
            self.assertEqual(self.session.infer('prompt', 'sample', model='example'), {'text':'ORBIT-42'})
            body = fetch.call_args.kwargs['body']
            self.assertTrue(body['stream'])
            self.assertFalse(body['store'])
            self.assertEqual(auth.Session(self.path).data['refresh_token'], 'rotated')
        with self.assertRaises(ValueError):
            auth.stream_text([b'data: {"type":"response.output_text.delta","delta":"partial"}'])

    def test_identity_verification(self):
        from cryptography.hazmat.primitives.asymmetric import rsa
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        now = int(auth.time.time())
        claims = dict(sub='owner', aud='client', iss=auth.ISSUER, exp=now+120, iat=now, nonce='nonce')
        signed = auth.jwt.encode(claims, key, algorithm='RS256')
        with patch.object(auth.jwt, 'PyJWKClient') as jwks:
            jwks.return_value.get_signing_key_from_jwt.return_value.key = key.public_key()
            self.assertEqual(auth.validate(signed, 'client', 'nonce'), 'owner')
            with self.assertRaises(ValueError):
                auth.validate(signed, 'client', 'other')
            with self.assertRaises(auth.jwt.InvalidAudienceError):
                auth.validate(signed, 'different', 'nonce')

    def test_lost_scope(self):
        self.session.accept(dict(self.session.data, client_id='example', sub='owner'),
                            dict(self.tokens, expires_in=1))
        with patch.object(auth, 'exchange', return_value=dict(self.tokens, scope='openid')), patch.object(auth, 'fetch') as fetch:
            self.assertEqual(self.session.infer('prompt', 'sample'), {'error':'login'})
            fetch.assert_not_called()
        self.assertFalse(auth.Session(self.path).status()['connected'])

    def test_quota_event_and_incomplete_response(self):
        with self.assertRaises(auth.UsageLimit):
            auth.stream_text([b'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}'])
        with self.assertRaises(ValueError):
            auth.stream_text([b'data: {"type":"response.output_text.delta","delta":"partial"}',
                              b'data: {"type":"response.incomplete"}'])

    def test_plan_access_errors_preserve_credentials(self):
        self.session.accept(dict(self.session.data, client_id='example'), self.tokens)
        for status, code, reason in [(403,'subscription_sharing_user_not_eligible','ineligible'),
                                     (503,'subscription_sharing_usage_unavailable','unavailable')]:
            body = io.BytesIO(json.dumps({'error':{'code':code}}).encode())
            error = auth.HTTPError('https://example.invalid',status,'unavailable',{},body)
            with patch.object(self.session, '_infer', side_effect=error):
                self.assertEqual(self.session.infer('prompt','sample'), {'error':reason})
                self.assertTrue(self.session.status()['connected'])

    def test_disconnect(self):
        self.session.accept(dict(self.session.data, client_id='example'), self.tokens)
        discovery = io.BytesIO(b'{"revocation_endpoint":"https://auth.openai.com/api/accounts/oauth/revoke"}')
        reply = io.BytesIO()
        reply.status = 200
        with patch.object(auth, 'fetch', side_effect=[discovery, reply]) as fetch:
            self.session.disconnect()
            self.assertEqual(fetch.call_args.args[1]['token_type_hint'], 'refresh_token')
        self.assertFalse(auth.Session(self.path).status()['connected'])
        self.assertFalse(self.session.status()['error'])
        self.assertEqual(auth.Session(self.path).data['client_id'], 'example')

    def test_corrupt_state_recovers_without_deleting_original(self):
        self.session.path.write_bytes(b'corrupt')
        recovered = auth.Session(self.path)
        self.assertEqual(recovered.error, 'corrupt')
        self.assertFalse(recovered.status()['connected'])
        self.assertEqual(next(self.path.glob('*.unreadable-*')).read_bytes(), b'corrupt')

    def test_unauthorized_refreshes_once_and_handles_quota(self):
        self.session.accept(dict(self.session.data, client_id='example'), self.tokens)
        failure = auth.HTTPError('https://example.invalid', 401, 'Unauthorized', {}, None)
        with patch.object(self.session, '_infer', side_effect=[failure, {'text':'ok'}]), patch.object(auth, 'exchange', return_value=self.tokens) as refresh:
            self.assertEqual(self.session.infer('prompt', 'sample'), {'text':'ok'})
            refresh.assert_called_once()
        with patch.object(self.session, '_infer', side_effect=auth.HTTPError('https://example.invalid',429,'quota',{},None)):
            self.assertEqual(self.session.infer('prompt','sample'), {'error':'quota'})
        self.assertTrue(self.session.status()['connected'])


class BridgeToolLimitTest(unittest.TestCase):
    def test_twenty_tools_allowed_twenty_one_rejected(self):
        import importlib.util
        path = Path(__file__).resolve().parents[1] / 'scripts' / 'codex-bridge.py'
        spec = importlib.util.spec_from_file_location('codex_bridge_limit_test', path)
        module = importlib.util.module_from_spec(spec)
        sys.path.insert(0, str(path.parent))
        try:
            spec.loader.exec_module(module)
        finally:
            sys.path.remove(str(path.parent))
        class Session:
            def turn(self, *args, **kwargs):
                return {'text': 'ok'}
        tool = {'type': 'function', 'name': 'list_notes', 'parameters': {'type': 'object'}}
        job = dict(action='turn', system='s', input=[{'role': 'user', 'content': 'x'}],
                   model='example', tools=[tool] * 20, tool_choice='auto', timeout=10)
        self.assertEqual(module.execute(Session(), job), {'text': 'ok'})
        with self.assertRaises(ValueError):
            module.execute(Session(), dict(job, tools=[tool] * 21))
        with self.assertRaises(ValueError):
            module.execute(Session(), dict(job, tools=[{'type': 'function', 'name': 'bad name', 'parameters': {}}]))
        with self.assertRaises(ValueError):
            module.execute(Session(), dict(job, tools=[{'type': 'function', 'name': 'ok'}]))


if __name__ == '__main__':
    unittest.main()
