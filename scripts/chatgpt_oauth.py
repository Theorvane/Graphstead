"""Single-user ChatGPT plan OAuth for the Windows desktop connector."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import secrets
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
import uuid
import webbrowser

import jwt
import win32crypt

ISSUER = 'https://auth.openai.com'
AUTH = ISSUER + '/api/accounts'
RESOURCE = 'https://api.openai.com/v1'
PLAN = 'chatgpt.tokens.use.direct'
SCOPE = 'openid profile email offline_access resource.invoke ' + PLAN
DYNAMIC = 'dynamic_agent_client'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(url, form=None, token=None, body=None):
    headers = {}
    data = None
    if form:
        data = urlencode(form).encode()
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if body:
        data = json.dumps(body).encode()
        headers.update({'Content-Type': 'application/json', 'Accept': 'text/event-stream'})
    req = Request(url, data=data, headers=headers)
    return build_opener(NoRedirect()).open(req, timeout=60 if body else 10)


def exchange(client_id, **grant):
    with fetch(AUTH + '/oauth/token', dict(client_id=client_id, resource=RESOURCE, **grant)) as r:
        return json.load(r)


def validate(raw, client_id, nonce):
    key = jwt.PyJWKClient(ISSUER + '/.well-known/jwks.json', timeout=10).get_signing_key_from_jwt(raw)
    claims = jwt.decode(raw, key.key, algorithms=['RS256'], issuer=ISSUER, audience=client_id,
                        options={'require': ['exp', 'sub', 'iat', 'nonce']})
    if claims['nonce'] != nonce or claims.get('azp', client_id) != client_id:
        raise ValueError('identity')
    return claims['sub']


class UsageLimit(Exception):
    pass


def usage_failure(code):
    if code in ('subscription_sharing_usage_limit_exceeded', 'rate_limit_exceeded',
                'usage_limit_reached', 'insufficient_quota'):
        return 'quota'
    if code in ('subscription_sharing_user_not_eligible', 'chatpass_v2_scope_not_authorized',
                'chatpass_v2_invalid_authorization_context'):
        return 'ineligible'
    if code in ('subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'):
        return 'unavailable'
    return None


def stream_text(response):
    deadline = time.monotonic() + 75
    chunks = []
    size = 0
    for line in response:
        size += len(line)
        if size > 8388608 or time.monotonic() > deadline:
            raise TimeoutError()
        if not line.startswith(b'data:'):
            continue
        event = json.loads(line[5:])
        kind = event.get('type')
        if kind == 'response.output_text.delta':
            chunks.append(event['delta'])
        elif kind == 'response.completed':
            if event.get('response', {}).get('status', 'completed') != 'completed':
                break
            text = ''.join(chunks).strip()
            if text:
                return text
            break
        elif kind in ('error', 'response.failed', 'response.incomplete'):
            error = event.get('error') or (event.get('response') or {}).get('error') or event
            reason = usage_failure(error.get('code'))
            if reason:
                raise UsageLimit(reason)
            break
    raise ValueError('incomplete')


class Callback(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        params = parse_qs(url.query)
        owner = self.server.owner
        if (url.path != '/auth/callback' or self.headers.get('Host') != self.server.address
                or params.get('state') != [owner.state]):
            self.send_error(400)
            return
        self.server.finished = True
        try:
            owner.finish(params)
            message = b'Connected to Graphstead. Close this tab and return to Agent settings.'
        except Exception:
            owner.error = 'denied' if 'error' in params else 'failed'
            message = b'Connection not completed. Return to Graphstead and try again.'
        self.send_response(200)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.end_headers()
        self.wfile.write(message)


class Loopback(HTTPServer):
    allow_reuse_address = False
    finished = False

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(3)
        return conn, addr

    def handle_error(self, *args):
        pass  # Never print callback credentials.


class Session:
    server = None
    error = ''

    def __init__(self, directory=None):
        root = directory or Path(os.environ['LOCALAPPDATA']) / 'Graphstead'
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / 'chatgpt.dpapi'
        if self.path.exists():
            raw = self.path.read_bytes()
            try:
                self.data = json.loads(win32crypt.CryptUnprotectData(raw, None, None, None, 1)[1])
                if not isinstance(self.data, dict) or not self.data.get('host'):
                    raise ValueError('invalid registration')
            except Exception:
                # Preserve unreadable encrypted bytes for manual recovery.
                self.path.rename(self.path.with_suffix('.unreadable-' + uuid.uuid4().hex))
                self.error = 'corrupt'
                self.save({'host': uuid.uuid4().urn})
        else:
            self.save({'host': uuid.uuid4().urn})

    def save(self, data):
        encrypted = win32crypt.CryptProtectData(json.dumps(data).encode(), 'Graphstead', None, None, None, 1)
        tmp = self.path.with_suffix('.tmp')
        tmp.write_bytes(encrypted)
        tmp.replace(self.path)
        self.data = data

    def status(self):
        return dict(connected=bool(self.data.get('refresh_token')) and self.error != 'expired', pending=bool(self.server),
                    error=self.error, model=self.data.get('display', ''))

    def stop(self):
        if self.server:
            self.server.server_close()
            self.server = None

    def poll(self):
        if self.server:
            self.server.handle_request()
            if self.server.finished:
                self.stop()
            elif time.monotonic() > self.until:
                self.stop()
                self.error = 'expired'

    def start(self):
        self.stop()
        self.error = ''
        self.state, self.nonce, self.verifier = [secrets.token_urlsafe(48) for _ in range(3)]
        self.server = Loopback(('127.0.0.1', 0), Callback)
        self.server.owner = self
        self.server.timeout = 0
        self.server.address = '127.0.0.1:' + str(self.server.server_port)
        self.uri = 'http://' + self.server.address + '/auth/callback'
        self.until = time.monotonic() + 300
        digest = hashlib.sha256(self.verifier.encode()).digest()
        params = dict(client_id=self.data.get('client_id', DYNAMIC), response_type='code',
                      redirect_uri=self.uri, scope=SCOPE, resource=RESOURCE, state=self.state,
                      nonce=self.nonce, ext_agent_host_id=self.data['host'], code_challenge_method='S256',
                      code_challenge=base64.urlsafe_b64encode(digest).decode().rstrip('='))
        if params['client_id'] == DYNAMIC:
            params['agent_name_hint'] = 'Graphstead'
        if not webbrowser.open(AUTH + '/authorize?' + urlencode(params)):
            self.stop()
            raise OSError('browser')

    def finish(self, params):
        if ('error' in params or params.get('state') != [self.state] or time.monotonic() > self.until
                or len(params.get('code', [])) != 1):
            raise ValueError('callback')
        previous = self.data.get('client_id')
        client, = params.get('client_id', [previous])
        if not client or client == DYNAMIC or (previous and client != previous):
            raise ValueError('registration')
        tokens = exchange(client, grant_type='authorization_code', code=params['code'][0],
                          redirect_uri=self.uri, code_verifier=self.verifier)
        subject = validate(tokens['id_token'], client, self.nonce)
        if not subject or subject != self.data.get('sub', subject):
            raise ValueError('account')
        self.accept(dict(host=self.data['host'], client_id=client, sub=subject), tokens)
        self.error = ''

    def accept(self, old, tokens):
        data = {**old, **tokens, 'expires': time.time() + int(tokens['expires_in'])}
        if (PLAN not in data.get('scope', '').split() or not tokens.get('access_token')
                or not data.get('refresh_token') or data.get('token_type', '').lower() != 'bearer'):
            raise ValueError('grant')
        self.save(data)

    def disconnect(self):
        self.stop()
        self.error = ''
        if self.data.get('refresh_token'):
            try:
                with fetch(ISSUER + '/.well-known/openid-configuration') as r:
                    endpoint = json.load(r)['revocation_endpoint']
                if not endpoint.startswith(ISSUER + '/'):
                    raise ValueError('issuer')
                with fetch(endpoint, dict(token=self.data['refresh_token'], token_type_hint='refresh_token',
                                          client_id=self.data['client_id'])) as r:
                    if r.status != 200:
                        raise ValueError('revoke')
            except Exception:
                self.error = 'revoke'
        self.clear_tokens()

    def clear_tokens(self):
        self.save({k: self.data[k] for k in ('host', 'sub', 'client_id') if k in self.data})

    def refresh(self):
        try:
            tokens = exchange(self.data['client_id'], grant_type='refresh_token',
                              refresh_token=self.data['refresh_token'])
        except HTTPError as exc:
            try:
                error = json.loads(exc.read(32768)).get('error')
            except (ValueError, AttributeError):
                raise exc
            code = error.get('code') if isinstance(error, dict) else error
            if code not in ('invalid_grant', 'invalid_refresh_token', 'token_expired',
                            'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'):
                raise
            self.clear_tokens()
            self.error = 'expired'
            return False
        if 'scope' in tokens and PLAN not in tokens['scope'].split():
            self.clear_tokens()
            self.error = 'denied'
            return False
        self.accept(self.data, tokens)
        return True

    def infer(self, system, user):
        if self.error == 'expired' or not self.data.get('refresh_token'):
            return {'error': 'login'}
        try:
            renewed = self.data['expires'] < time.time() + 120
            if renewed and not self.refresh():
                return {'error': 'login'}
            try:
                return self._infer(system, user)
            except HTTPError as exc:
                if exc.code != 401 or renewed:
                    raise
                if not self.refresh():
                    return {'error': 'login'}
                return self._infer(system, user)
        except UsageLimit as exc:
            return {'error': str(exc)}
        except HTTPError as exc:
            if exc.code == 401:
                self.error = 'expired'
                return {'error': 'login'}
            if exc.code in (403,503):
                try:
                    body = json.loads(exc.read(32768))
                    reason = usage_failure((body.get('error') or body).get('code'))
                except (AttributeError, ValueError):
                    reason = None
                return {'error': reason or ('auth' if exc.code == 403 else 'unavailable')}
            if exc.code == 429:
                return {'error': 'quota'}
            raise

    def _infer(self, system, user):
        token = self.data['access_token']
        if not self.data.get('model'):
            with fetch(RESOURCE + '/models', token=token) as r:
                item = next(m for m in json.load(r)['models'] if m.get('visibility') == 'list')
            self.save(dict(self.data, model=item['slug'], display=item.get('display_name') or item['slug']))
        body = dict(model=self.data['model'], instructions=system, store=False, stream=True,
                    input=[dict(role='user', content=user)])
        with fetch(RESOURCE + '/responses', token=token, body=body) as r:
            return {'text': stream_text(r)}
