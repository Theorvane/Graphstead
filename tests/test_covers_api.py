import asyncio
import io
import json
import os
import time
import unittest
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient
from starlette.requests import Request as StarletteRequest

from app import covers_api
from app.access import AccessScope
from app.application import cover_commands
from app.domain.access import Principal

ORIGIN = 'https://cover.example.invalid'


class FakeCommands:
    def __init__(self):
        self.calls = []
        self.media_bytes = b'RIFF\x0c\x00\x00\x00WEBPVP8 ' + b'\x00' * 16
        self.fail = {}

    def _maybe_fail(self, name):
        if name in self.fail:
            raise self.fail[name]

    def gallery(self, scope, session_id, **kwargs):
        self._maybe_fail('gallery')
        self.calls.append(('gallery', scope.principal.user_id, scope.principal.workspace_id,
                           session_id, kwargs))
        return {'providers': [], 'categories': [], 'items': [], 'has_more': False}

    def search(self, scope, session_id, body):
        self._maybe_fail('search')
        self.calls.append(('search', scope.principal.user_id, scope.principal.workspace_id,
                           session_id, body))
        return {'providers': [], 'categories': [], 'items': [], 'has_more': False}

    def preview(self, scope, session_id, candidate_id):
        self._maybe_fail('preview')
        self.calls.append(('preview', scope.principal.user_id, candidate_id))
        return self.media_bytes, 'image/webp'

    def select(self, scope, session_id, body):
        self._maybe_fail('select')
        self.calls.append(('select', scope.principal.user_id, body))
        return {'cover': 'cover:' + 'a' * 32, 'credit': {}, 'width': 1, 'height': 1}

    def resolve(self, scope, entries):
        self._maybe_fail('resolve')
        self.calls.append(('resolve', scope.principal.user_id, entries))
        return {'entries': entries[:1]}

    def media(self, scope, session_id, wid, kind, target_id, asset_hex, size):
        self._maybe_fail('media')
        self.calls.append(('media', scope.principal.user_id, scope.principal.workspace_id,
                           wid, kind, target_id, asset_hex, size))
        return self.media_bytes, 'image/webp'


def make_request(path, method='GET', headers=None):
    raw_headers = []
    for key, value in (headers or {}).items():
        raw_headers.append((key.lower().encode(), value.encode()))
    scope = {
        'type': 'http', 'method': method, 'path': path, 'raw_path': path.encode(),
        'query_string': b'', 'headers': raw_headers, 'scheme': 'https',
        'server': ('cover.example.invalid', 443), 'client': ('127.0.0.1', 1),
    }
    return StarletteRequest(scope)


class CoverApiHarness:
    def __init__(self, role='editor', workspace_id='11111111-1111-1111-1111-111111111111',
                 user_id='22222222-2222-2222-2222-222222222222'):
        self.role = role
        self.workspace_id = workspace_id
        self.user_id = user_id
        self.commands = FakeCommands()
        self.app = FastAPI()
        self.origin = ORIGIN

        def current(request: Request):
            token = request.headers.get('x-test-session', 'valid-session')
            if token != 'valid-session':
                raise HTTPException(401, 'Login required')
            row = {
                'token': 'hashed-session-token',
                'user_id': self.user_id,
                'workspace_id': self.workspace_id,
                'role': self.role,
                'scope': AccessScope(Principal(self.user_id, self.workspace_id),
                                     state=request.scope.setdefault('state', {})),
            }
            return row

        def write_guard(request: Request, session=None):
            if request.headers.get('origin') != self.origin:
                raise HTTPException(403, 'CSRF validation failed')
            if request.headers.get('x-csrf', '') != 'csrf-token':
                raise HTTPException(403, 'CSRF validation failed')
            row = current(request)
            if row['role'] == 'viewer':
                raise HTTPException(403, 'cover_forbidden')
            return row

        def workspace_current(request: Request, wid: str):
            header = request.headers.get('x-workspace-id')
            if header and header != wid:
                raise HTTPException(400, 'cover_unavailable')
            token = request.headers.get('x-test-session', 'valid-session')
            if token != 'valid-session':
                raise HTTPException(401, 'Login required')
            row = {
                'token': 'hashed-session-token',
                'user_id': self.user_id,
                'workspace_id': wid,
                'role': self.role,
                'scope': AccessScope(Principal(self.user_id, wid),
                                     state=request.scope.setdefault('state', {})),
            }
            return row

        @self.app.middleware('http')
        async def add_private_headers(request, call_next):
            response = await call_next(request)
            response.headers.setdefault('X-Content-Type-Options', 'nosniff')
            response.headers['Cache-Control'] = 'no-store'
            return response

        covers_api.register_covers_api(self.app, current, write_guard,
                                       workspace_current=workspace_current)
        self.client = TestClient(self.app, raise_server_exceptions=False)
        self.patch = patch.object(cover_commands, 'get_default_commands',
                                  return_value=self.commands)
        self.patch.start()

    def close(self):
        self.patch.stop()

    def post(self, path, body=None, *, csrf=True, origin=ORIGIN, raw=None, headers=None):
        h = dict(headers or {})
        if csrf:
            h.setdefault('x-csrf', 'csrf-token')
        if origin is not None:
            h['origin'] = origin
        content = raw if raw is not None else json.dumps(body if body is not None else {}).encode()
        if raw is not None and 'content-type' not in h:
            h['content-type'] = 'application/json'
        return self.client.post(path, content=content, headers=h)


class CoverApiTransportTests(unittest.TestCase):
    def setUp(self):
        self.h = CoverApiHarness()

    def tearDown(self):
        self.h.close()

    def test_csrf_origin_and_session_gates(self):
        body = {'target': {'kind': 'draft', 'nonce': '33333333-3333-4333-8333-333333333333'},
                'provider': 'curated', 'q': 'sea'}
        # Missing CSRF
        r = self.h.post('/api/covers/search', body, csrf=False)
        self.assertEqual(r.status_code, 403)
        # Wrong CSRF
        r = self.h.post('/api/covers/search', body, headers={'x-csrf': 'wrong'})
        self.assertEqual(r.status_code, 403)
        # Wrong Origin
        r = self.h.post('/api/covers/search', body, origin='https://evil.example')
        self.assertEqual(r.status_code, 403)
        # Missing Origin
        r = self.h.post('/api/covers/search', body, origin=None)
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.h.commands.calls, [])
        # Valid POST reaches command only after CSRF/Origin checks.
        r = self.h.post('/api/covers/search', body)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.h.commands.calls[-1][0], 'search')
        # Logout/expired session rejected before command.
        r = self.h.client.get('/api/covers/gallery', headers={'x-test-session': 'dead'})
        self.assertEqual(r.status_code, 401)
        # All POST endpoints require write_guard, including read-only search/resolve.
        for path, payload in (
            ('/api/covers/search', body),
            ('/api/covers/select', {'target': body['target'], 'candidate_id': 'a' * 32,
                                    'request_id': '44444444-4444-4444-8444-444444444444'}),
            ('/api/covers/resolve', {'entries': []}),
        ):
            r = self.h.post(path, payload, csrf=False)
            self.assertEqual(r.status_code, 403, path)
        # Viewer role is denied for the picker writes.
        h_viewer = CoverApiHarness(role='viewer')
        try:
            r = h_viewer.post('/api/covers/search', body)
            self.assertEqual(r.status_code, 403)
            self.assertNotIn('search', [c[0] for c in h_viewer.commands.calls])
        finally:
            h_viewer.close()

    def test_strict_json_stream_validation(self):
        target = {'kind': 'draft', 'nonce': '33333333-3333-4333-8333-333333333333'}
        good = {'target': target, 'provider': 'curated', 'q': 'sea'}
        # Content-Encoding rejected
        r = self.h.post('/api/covers/search', good, headers={'content-encoding': 'gzip'})
        self.assertEqual(r.status_code, 400)
        # Duplicate key
        raw = json.dumps(good)[:-1] + ', "provider": "curated"}'
        r = self.h.post('/api/covers/search', raw=raw.encode())
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json(), {'detail': 'cover_invalid'})
        # Non-finite constant
        raw = b'{"target":{"kind":"draft","nonce":"33333333-3333-4333-8333-333333333333"},"provider":"curated","q":"x","page":NaN}'
        r = self.h.post('/api/covers/search', raw=raw)
        self.assertEqual(r.status_code, 400)
        # Unknown key
        bad = dict(good, extra='x')
        r = self.h.post('/api/covers/search', bad)
        self.assertEqual(r.status_code, 400)
        # Missing required key
        r = self.h.post('/api/covers/search', {'provider': 'curated'})
        self.assertEqual(r.status_code, 400)
        # Controls inside nested string
        bad = json.loads(json.dumps(good))
        bad['q'] = 'sea\x00evil'
        r = self.h.post('/api/covers/search', bad)
        self.assertEqual(r.status_code, 400)
        # Body cap 16 KiB
        huge = dict(good, q='a' * 17000)
        r = self.h.post('/api/covers/search', huge)
        self.assertEqual(r.status_code, 400)
        # Invalid JSON / non-object
        for raw in (b'{', b'[]', b'', b'null', b'"str"'):
            r = self.h.post('/api/covers/search', raw=raw)
            self.assertEqual(r.status_code, 400, raw)
        self.assertEqual(self.h.commands.calls, [])

    def test_resolve_validates_forged_and_malformed_handles(self):
        target = {'kind': 'note', 'id': '44444444-4444-4444-8444-444444444444'}
        good_handle = 'cover:' + 'a' * 32
        r = self.h.post('/api/covers/resolve', {'entries': [{'target': target, 'cover': good_handle}]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()['entries'][0]['cover'], good_handle)
        # Forged / legacy / URL / CSS / oversize / control / non-handle rejected at edge.
        for bad_cover in (
            'cover:' + 'A' * 32, 'cover:' + 'g' * 32, 'cover:' + 'a' * 31,
            'https://example.com/a.jpg', 'data:image/png;base64,AA', 'url(x)',
            'blue', 'gradient-ocean', '', 7, None, good_handle + '\n',
        ):
            with self.subTest(bad_cover=bad_cover):
                r = self.h.post('/api/covers/resolve', {'entries': [
                    {'target': target, 'cover': bad_cover}]})
                self.assertEqual(r.status_code, 400)
        self.h.commands.calls.clear()
        # Target union rejects extra keys, non-canonical UUIDs, unknown kinds.
        for bad_target in (
            {'kind': 'note', 'id': 'not-a-uuid'},
            {'kind': 'note', 'id': '44444444-4444-4444-8444-44444444444A'},
            {'kind': 'note', 'id': target['id'], 'extra': 1},
            {'kind': 'item', 'id': target['id']},
            {'kind': 'draft', 'id': target['id']},
            {'kind': 'other', 'id': target['id']},
            {'kind': 'note', 'id': target['id'], 'collection_id': target['id']},
        ):
            r = self.h.post('/api/covers/resolve', {'entries': [
                {'target': bad_target, 'cover': good_handle}]})
            self.assertEqual(r.status_code, 400, bad_target)
        # More than 50 entries rejected.
        entries = [{'target': target, 'cover': good_handle}] * 51
        r = self.h.post('/api/covers/resolve', {'entries': entries})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.h.commands.calls, [])

    def test_binary_headers_nosniff_no_store_and_no_upstream_leak(self):
        r = self.h.client.get('/api/covers/preview/' + 'a' * 32)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers['content-type'], 'image/webp')
        self.assertEqual(r.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(r.headers['cache-control'], 'no-store')
        self.assertEqual(r.headers['cross-origin-resource-policy'], 'same-origin')
        self.assertEqual(int(r.headers['content-length']), len(r.content))
        self.assertEqual(r.content, self.h.commands.media_bytes)
        self.assertNotIn('location', {k.lower() for k in r.headers})
        wid = '11111111-1111-1111-1111-111111111111'
        nid = '44444444-4444-4444-8444-444444444444'
        asset = 'b' * 32
        r = self.h.client.get(f'/api/covers/media/{wid}/note/{nid}/{asset}/card')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers['content-type'], 'image/webp')
        self.assertEqual(r.headers['x-content-type-options'], 'nosniff')
        self.assertEqual(r.headers['cache-control'], 'no-store')
        self.assertEqual(r.headers['cross-origin-resource-policy'], 'same-origin')
        self.assertEqual(self.h.commands.calls[-1][0], 'media')
        self.assertEqual(self.h.commands.calls[-1][3:], (wid, 'note', nid, asset, 'card'))
        # Conflicting workspace header rejected.
        r = self.h.client.get(f'/api/covers/media/{wid}/note/{nid}/{asset}/card',
                              headers={'x-workspace-id': '99999999-9999-4999-8999-999999999999'})
        self.assertEqual(r.status_code, 400)
        # Query string/range is ignored; no redirect and no extra headers.
        r = self.h.client.get(f'/api/covers/media/{wid}/note/{nid}/{asset}/card?size=original',
                              headers={'range': 'bytes=0-10'})
        self.assertEqual(r.status_code, 200)
        self.assertNotIn('accept-ranges', {k.lower() for k in r.headers})
        self.assertNotIn('etag', {k.lower() for k in r.headers})

    def test_closed_error_mapping_and_retry_after(self):
        err = cover_commands.CoverCommandError(429, 'cover_rate_limited', retry_after=7)
        self.h.commands.fail['search'] = err
        body = {'target': {'kind': 'draft', 'nonce': '33333333-3333-4333-8333-333333333333'},
                'provider': 'curated', 'q': 'sea'}
        r = self.h.post('/api/covers/search', body)
        self.assertEqual(r.status_code, 429)
        self.assertEqual(r.json(), {'detail': 'cover_rate_limited'})
        self.assertEqual(r.headers['retry-after'], '7')
        self.assertEqual(r.headers['cache-control'], 'no-store')
        for status, code in ((410, 'cover_expired'), (504, 'cover_timeout'),
                             (502, 'cover_invalid_upstream'), (503, 'cover_unavailable'),
                             (404, 'cover_unavailable'), (409, 'cover_conflict')):
            self.h.commands.fail['preview'] = cover_commands.CoverCommandError(status, code)
            r = self.h.client.get('/api/covers/preview/' + 'a' * 32)
            self.assertEqual(r.status_code, status)
            self.assertEqual(r.json(), {'detail': code})
            self.assertEqual(r.headers['cache-control'], 'no-store')
        # Unexpected internal exception maps to closed 503 code, never raw details.
        self.h.commands.fail['preview'] = RuntimeError('secret canary /internal')
        r = self.h.client.get('/api/covers/preview/' + 'a' * 32)
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json(), {'detail': 'cover_unavailable'})
        self.assertNotIn('canary', r.text)

    def test_csp_and_framework_error_sanitization_unchanged(self):
        with patch.dict(os.environ, ORIGIN='https://cover.example.invalid'):
            from app import main
        headers = main._security_headers('nonce-test')
        self.assertEqual(
            headers['Content-Security-Policy'],
            "default-src 'self'; script-src 'self'; style-src 'self' 'nonce-nonce-test'; "
            "style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; "
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        )
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(headers['Cache-Control'], 'no-store')
        # main maps cover-route ValueError and RequestValidationError to fixed code/status.
        async def check():
            req = make_request('/api/covers/search')
            resp = await main.bad_value(req, ValueError('secret /input?query=canary'))
            self.assertEqual(resp.status_code, 400)
            self.assertEqual(json.loads(resp.body), {'detail': 'cover_unavailable'})
            resp2 = await main.invalid_request(req, ValueError('secret'))
            self.assertEqual(resp2.status_code, 400)
            self.assertEqual(json.loads(resp2.body), {'detail': 'cover_unavailable'})
            # Public share cover route is sanitized too.
            req3 = make_request('/api/public/share/token/notes/n/cover/abc')
            resp3 = await main.bad_value(req3, ValueError('secret'))
            self.assertEqual(json.loads(resp3.body), {'detail': 'cover_unavailable'})
        asyncio.run(check())

    def test_blocking_cover_commands_do_not_stall_event_loop(self):
        original = {
            name: getattr(self.h.commands, name)
            for name in ('search', 'select', 'resolve')
        }

        def slow(fn):
            def wrapper(*args, **kwargs):
                time.sleep(0.08)
                return fn(*args, **kwargs)
            return wrapper

        async def check():
            transport = httpx.ASGITransport(app=self.h.app)
            headers = {'origin': ORIGIN, 'x-csrf': 'csrf-token'}
            target = {'kind': 'draft', 'nonce': '33333333-3333-4333-8333-333333333333'}
            requests = (
                ('search', '/api/covers/search', {'target': target, 'provider': 'curated', 'q': 'sea'}),
                ('select', '/api/covers/select', {
                    'target': target, 'candidate_id': 'a' * 32,
                    'request_id': '44444444-4444-4444-8444-444444444444',
                }),
                ('resolve', '/api/covers/resolve', {'entries': []}),
            )
            async with httpx.AsyncClient(transport=transport, base_url=ORIGIN) as client:
                for name, path, body in requests:
                    setattr(self.h.commands, name, slow(original[name]))
                    ready = asyncio.Event()
                    timing = {}

                    async def heartbeat():
                        timing['start'] = time.monotonic()
                        ready.set()
                        await asyncio.sleep(0.005)
                        timing['elapsed'] = time.monotonic() - timing['start']

                    pulse = asyncio.create_task(heartbeat())
                    await ready.wait()
                    request_task = asyncio.create_task(
                        client.post(path, json=body, headers=headers))
                    await pulse
                    response = await request_task
                    setattr(self.h.commands, name, original[name])
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertLess(
                        timing['elapsed'], 0.06,
                        f'{name} blocked event loop for {timing["elapsed"]:.3f}s',
                    )

        asyncio.run(check())


class CoverDefaultFactoryTests(unittest.TestCase):
    def test_default_factory_wires_pinned_http_and_preserves_provider_gates(self):
        from app.infra.cover_http import HttpResponse
        from app.infra.cover_providers import CoverProviderError
        try:
            from test_cover_providers import (
                CANARY_PEXELS, CANARY_UNSPLASH, PEXELS_PHOTO, UNSPLASH_PHOTO,
            )
        except ImportError:
            from tests.test_cover_providers import (
                CANARY_PEXELS, CANARY_UNSPLASH, PEXELS_PHOTO, UNSPLASH_PHOTO,
            )

        class OfflineTransport:
            def __init__(self):
                self.calls = []

            def request(self, **kw):
                self.calls.append((kw['provider'], kw['host'], kw['path']))
                if kw['host'] == 'api.pexels.com' and kw['path'] == '/v1/search':
                    payload = {'total_results': 1, 'photos': [PEXELS_PHOTO]}
                elif kw['host'] == 'api.unsplash.com' and kw['path'] == '/search/photos':
                    payload = {'total': 1, 'results': [UNSPLASH_PHOTO]}
                else:
                    return HttpResponse(404, (), b'', '')
                return HttpResponse(
                    200, (('content-type', 'application/json'),),
                    json.dumps(payload).encode(), 'application/json',
                )

        transport = OfflineTransport()
        env = {
            'PEXELS_API_KEY': CANARY_PEXELS,
            'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH,
            'UNSPLASH_SELF_HOSTING_APPROVED': 'true',
        }
        with patch.dict(os.environ, env, clear=False), \
                patch.object(covers_api, 'CoverHttpClient', lambda: transport):
            commands = covers_api._build_default_commands()
            availability = {
                row['id']: row['available']
                for row in commands.providers.availability()
            }
            self.assertTrue(availability['curated'])
            self.assertTrue(availability['pexels'])
            self.assertTrue(availability['unsplash'])
            self.assertFalse(availability['commons'])
            pexels = commands.providers.search(
                'pexels', 'sunset', lang='en', user_key='factory-user')
            self.assertEqual(pexels['items'][0]['provider'], 'pexels')
            unsplash = commands.providers.search(
                'unsplash', 'mountain', lang='en', user_key='factory-user')
            self.assertEqual(unsplash['items'][0]['provider'], 'unsplash')
            with self.assertRaises(CoverProviderError) as ctx:
                commands.providers.search('commons', 'example', user_key='factory-user')
            self.assertEqual(ctx.exception.code, 'provider_unavailable')
            self.assertEqual(
                [call for call in transport.calls if call[0] == 'commons'], [])

        # Approval is exact lowercase 'true'; a key alone or other spelling stays hidden.
        for approval in ('false', 'True', 'yes'):
            hidden_transport = OfflineTransport()
            hidden_env = {
                'PEXELS_API_KEY': CANARY_PEXELS,
                'UNSPLASH_ACCESS_KEY': CANARY_UNSPLASH,
                'UNSPLASH_SELF_HOSTING_APPROVED': approval,
            }
            with patch.dict(os.environ, hidden_env, clear=False), \
                    patch.object(covers_api, 'CoverHttpClient', lambda: hidden_transport):
                hidden = covers_api._build_default_commands()
                hidden_availability = {
                    row['id']: row['available']
                    for row in hidden.providers.availability()
                }
                self.assertFalse(hidden_availability['unsplash'], approval)
                with self.assertRaises(CoverProviderError) as ctx:
                    hidden.providers.search('unsplash', 'mountain', user_key='factory-user')
                self.assertEqual(ctx.exception.code, 'provider_unavailable')
                self.assertEqual(
                    [call for call in hidden_transport.calls if call[0] == 'unsplash'], [])


if __name__ == '__main__':
    unittest.main()


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1',
                     'disposable PostgreSQL fixture requires explicit opt-in')
class CoverApiSqlBoundaryTests(unittest.TestCase):
    """Viewer, secondary-workspace and direct-share route boundaries over real PG."""
    @classmethod
    def setUpClass(cls):
        import test_covers_sql as sql_helpers
        from test_collections_sql import DatabaseSQLFixture
        from test_knowledge_sql import SQLFixture
        import psycopg
        from psycopg.rows import dict_row
        cls._sql_helpers = sql_helpers
        cls._fixture = type('Fixture', (DatabaseSQLFixture,), {
            'db': lambda self: sql_helpers.ClosingSQLFixture(psycopg.connect(
                host=str(self.socket), port=15439, dbname='postgres',
                options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
                row_factory=dict_row))
        })
        cls._fixture.setUpClass()

    @classmethod
    def tearDownClass(cls):
        cls._fixture.tearDownClass()

    def setUp(self):
        import hashlib
        import uuid
        from unittest.mock import patch
        import test_covers_sql as sql_helpers
        from app import share_links
        self.f = self._fixture()
        self.f.setUp()
        self.addCleanup(self.f.tearDown)
        # Reuse the same fixture methods on this test instance.
        self.__dict__.update(self.f.__dict__)
        self.db = self.f.db
        self.patches = self.f.patches
        from app.application import cover_commands
        from app.infra import cover_images
        from app.infra.cover_providers import CoverProviders, ProviderSettings
        from app import workspace_api
        self.patches.enter_context(patch.dict(cover_commands._DEFAULT_DEPENDENCIES, {
            'storage': sql_helpers.cover_storage, 'images': cover_images, 'db': self.db,
            'mutation': workspace_api.mutation,
        }))
        self.clock = sql_helpers.FakeClock()
        self.commands = cover_commands.CoverCommands(
            providers=CoverProviders(settings=ProviderSettings()),
            clock=self.clock,
        )
        self.patches = self.f.patches
        self.patches.enter_context(patch.object(share_links, 'db', self.db))
        self.patches.enter_context(patch.object(cover_commands, '_DEFAULT_COMMANDS', self.commands))
        from app.infra import cover_storage
        self.fakes3 = sql_helpers.FakeS3(self.objects)
        self.patches.enter_context(patch.object(cover_storage, 'make_client', lambda: self.fakes3))
        self.api = TestClient(self.f.main.app, base_url='https://example.invalid')
        self.sessions = {}
        for uid, label in ((self.f.editor_uid, 'e'), (self.f.viewer_uid, 'v'),
                           (self.f.nonmember_uid, 'o'), (self.f.foreign_uid, 'x')):
            token = f't-{label}-{uuid.uuid4().hex}'
            csrf = f'c-{label}-{uuid.uuid4().hex}'
            with self.f.db() as c:
                c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 day',%s)",
                          (hashlib.sha256(token.encode()).hexdigest(), csrf, uid))
            self.sessions[uid] = (token, csrf)
        with self.f.db() as c:
            self.secondary = str(uuid.uuid4())
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Second')", (self.secondary,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'editor')", (self.secondary, self.f.editor_uid))

    def req(self, uid, method, path, body=None, workspace=None):
        token, csrf = self.sessions[uid]
        headers = {}
        if method != 'GET':
            headers['origin'] = 'https://example.invalid'
            headers['x-csrf'] = csrf
        if workspace:
            headers['x-workspace-id'] = workspace
        kw = {'headers': headers, 'cookies': {'__Host-wiki': token}}
        if body is not None:
            kw['json'] = body
        return self.api.request(method, path, **kw)

    def test_viewer_secondary_workspace_direct_share_and_forged_handle(self):
        import uuid
        from app.workspace_migration import DEFAULT
        # Viewer denied picker, editor allowed.
        self.assertEqual(self.req(self.f.viewer_uid, 'GET', '/api/covers/gallery').status_code, 403)
        g = self.req(self.f.editor_uid, 'GET', '/api/covers/gallery')
        self.assertEqual(g.status_code, 200)
        cand = g.json()['items'][0]['candidate_id']
        # Secondary workspace selection binds there; media path requires matching selector.
        g2 = self.req(self.f.editor_uid, 'GET', '/api/covers/gallery', workspace=self.secondary)
        self.assertEqual(g2.status_code, 200)
        cand2 = g2.json()['items'][0]['candidate_id']
        nonce = str(uuid.uuid4())
        sel = self.req(self.f.editor_uid, 'POST', '/api/covers/select', {
            'target': {'kind': 'draft', 'nonce': nonce}, 'candidate_id': cand2,
            'request_id': str(uuid.uuid4())}, workspace=self.secondary)
        self.assertEqual(sel.status_code, 200, sel.text)
        handle = sel.json()['cover']
        hex_id = handle.split(':', 1)[1]
        self.assertEqual(self.req(self.f.editor_uid, 'GET',
            f'/api/covers/media/{self.secondary}/draft/{nonce}/{hex_id}/card',
            workspace=DEFAULT).status_code, 400)
        self.assertEqual(self.req(self.f.editor_uid, 'GET',
            f'/api/covers/media/{self.secondary}/draft/{nonce}/{hex_id}/card',
            workspace=self.secondary).status_code, 200)
        # Direct note share editor outside workspace can pick/bind that note only.
        foreign_note = self.f.make_note('Direct Share Note', workspace_id=self.f.foreign_wid)
        with self.f.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'editor',%s)",
                      (foreign_note, self.f.nonmember_uid, self.f.foreign_uid))
        shared = self.req(self.f.nonmember_uid, 'GET', f'/api/covers/gallery?note_id={foreign_note}')
        self.assertEqual(shared.status_code, 200, shared.text)
        shared_cand = shared.json()['items'][0]['candidate_id']
        sel2 = self.req(self.f.nonmember_uid, 'POST', '/api/covers/select', {
            'target': {'kind': 'note', 'id': foreign_note}, 'candidate_id': shared_cand,
            'request_id': str(uuid.uuid4())})
        self.assertEqual(sel2.status_code, 200, sel2.text)
        bound = self.req(self.f.nonmember_uid, 'PUT', f'/api/notes/{foreign_note}/meta', {
            'cover': sel2.json()['cover'], 'expected_cover': ''})
        self.assertEqual(bound.status_code, 200, bound.text)
        self.assertEqual(self.req(self.f.nonmember_uid, 'GET', '/api/covers/gallery').status_code, 403)
        # Forged handle write yields generic 404 and leaves cover intact.
        forged = self.req(self.f.nonmember_uid, 'PUT', f'/api/notes/{foreign_note}/meta', {
            'cover': 'cover:' + 'f' * 32, 'expected_cover': sel2.json()['cover']})
        self.assertEqual(forged.status_code, 404)
        self.assertEqual(forged.json(), {'detail': 'cover_unavailable'})
        with self.f.db() as c:
            self.assertEqual(c.execute('SELECT cover FROM notes WHERE id=%s', (foreign_note,)).fetchone()['cover'],
                             sel2.json()['cover'])
