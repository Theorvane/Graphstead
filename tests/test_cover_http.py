import os
import re
import ssl
import threading
import time
import unittest
from unittest.mock import patch

from app.infra import cover_http as ch
from app.infra.cover_http import (
    CoverHttpClient, CoverHttpError, EndpointPolicy, HttpResponse,
)

PUBLIC_IP = '93.184.216.34'
OTHER_PUBLIC_IP = '93.184.216.35'
POLICY = EndpointPolicy(
    hosts=frozenset({'api.example.invalid'}),
    path_patterns=(re.compile('/v1/search'),),
    credential_hosts=frozenset({'api.example.invalid'}),
)


class FakeRawSocket:
    instances = []

    def __init__(self, version=4):
        self.version = version
        self.timeout = None
        self.connected = []
        self.peer = None
        self.closed = False
        self.sent = bytearray()
        self.recv_script = []
        self.recv_hook = None
        FakeRawSocket.instances.append(self)

    def settimeout(self, value):
        self.timeout = value

    def connect(self, address):
        self.connected.append(address)
        self.peer = address

    def getpeername(self):
        return (self.peer[0], self.peer[1]) if self.peer else ('0.0.0.0', 0)

    def sendall(self, data):
        self.sent.extend(data)

    def recv(self, size):
        if self.recv_hook is not None:
            self.recv_hook(self)
        if self.recv_script:
            return self.recv_script.pop(0)
        return b''

    def close(self):
        self.closed = True

    def shutdown(self, how):
        pass

    def getsockopt(self, *args):
        return 0


class FakeTLSSocket:
    def __init__(self, raw):
        self.raw = raw
        self.timeout = None
        self.closed = False

    def settimeout(self, value):
        self.timeout = value

    def do_handshake(self):
        pass

    def sendall(self, data):
        return self.raw.sendall(data)

    def recv(self, size):
        return self.raw.recv(size)

    def close(self):
        self.closed = True
        self.raw.close()

    def shutdown(self, how):
        pass


class FakeTLSContext:
    def __init__(self, *, check_hostname=True, verify_mode=ssl.CERT_REQUIRED,
                 minimum_version=ssl.TLSVersion.TLSv1_2, wrap_none=False):
        self.check_hostname = check_hostname
        self.verify_mode = verify_mode
        self.minimum_version = minimum_version
        self.wrap_none = wrap_none
        self.server_names = []
        self.wrapped = []

    def wrap_socket(self, raw, server_hostname=None, do_handshake_on_connect=True):
        self.server_names.append(server_hostname)
        if self.wrap_none:
            return None
        sock = FakeTLSSocket(raw)
        self.wrapped.append(sock)
        return sock


def response_bytes(body=b'{"ok":true}', *, status='200 OK', headers=None, chunked=False,
                   extra=b''):
    if headers is None:
        headers = [('Content-Type', 'application/json')]
        if chunked:
            headers.append(('Transfer-Encoding', 'chunked'))
        else:
            headers.append(('Content-Length', str(len(body))))
    head = f'HTTP/1.1 {status}\r\n' + ''.join(f'{k}: {v}\r\n' for k, v in headers) + '\r\n'
    if chunked:
        chunk = (f'{len(body):x}\r\n'.encode() + body + b'\r\n0\r\n\r\n')
        return head.encode() + chunk + extra
    return head.encode() + body + extra


class CoverHttpTests(unittest.TestCase):
    def setUp(self):
        FakeRawSocket.instances = []

    def make_client(self, *, resolver_ips=(PUBLIC_IP,), tls=None, script=None,
                    peer_override=None, resolver_delay=0, resolver_error=None,
                    max_global=4, max_per_user=2, recv_hook=None, clock=time.monotonic):
        resolver_calls = []

        def resolver(host, port):
            resolver_calls.append((host, port))
            if resolver_delay:
                time.sleep(resolver_delay)
            if resolver_error is not None:
                raise resolver_error
            return list(resolver_ips)

        class SocketFactory:
            def __call__(self, version):
                sock = FakeRawSocket(version)
                if peer_override is not None:
                    real_connect = sock.connect

                    def connect(address):
                        real_connect(address)
                        sock.peer = (peer_override, address[1])
                    sock.connect = connect
                if script is not None:
                    sock.recv_script = list(script)
                if recv_hook is not None:
                    sock.recv_hook = recv_hook
                return sock

        factory = SocketFactory()
        tls_context = tls or FakeTLSContext()
        client = CoverHttpClient(
            resolver=resolver, socket_factory=factory,
            tls_context_factory=lambda: tls_context, clock=clock,
            max_global=max_global, max_per_user=max_per_user,
        )
        return client, resolver_calls, tls_context, factory

    def request(self, client, **overrides):
        kwargs = dict(
            provider='pexels', host='api.example.invalid', path='/v1/search',
            params=[('query', 'hello')], policy=POLICY, kind='metadata',
            user_key='user-a', credential=None, credential_scheme=None, user_agent=None,
        )
        kwargs.update(overrides)
        return client.request(**kwargs)

    def test_pinned_numeric_ip_sni_host_and_no_ambient_proxy_or_cookie(self):
        body = b'{"ok":true}'
        script = [response_bytes(body)]
        client, calls, tls, factory = self.make_client(script=script)
        old_env = {k: os.environ.get(k) for k in ('HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY')}
        try:
            os.environ['HTTPS_PROXY'] = 'http://127.0.0.1:9'
            os.environ['HTTP_PROXY'] = 'http://127.0.0.1:9'
            os.environ['ALL_PROXY'] = 'http://127.0.0.1:9'
            resp = self.request(client, credential='synthetic-key-123', credential_scheme='bearer',
                                params=[('query', 'hello world<>&')])
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertIsInstance(resp, HttpResponse)
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.body, body)
        self.assertEqual(resp.content_type, 'application/json')
        self.assertEqual(calls, [('api.example.invalid', 443)])
        raw = FakeRawSocket.instances[-1]
        self.assertEqual(raw.connected, [(PUBLIC_IP, 443)])
        self.assertEqual(tls.server_names, ['api.example.invalid'])
        request_text = raw.sent.decode('ascii')
        self.assertTrue(request_text.startswith('GET /v1/search?query=hello%20world%3C%3E%26 HTTP/1.1\r\n'))
        self.assertIn('\r\nHost: api.example.invalid\r\n', request_text)
        self.assertIn('\r\nAccept-Encoding: identity\r\n', request_text)
        self.assertIn('\r\nAuthorization: Bearer synthetic-key-123\r\n', request_text)
        self.assertNotIn('Cookie', request_text)
        self.assertNotIn('Referer', request_text)
        self.assertNotIn('Proxy-Authorization', request_text)
        self.assertNotIn('User-Agent', request_text)
        self.assertTrue(client.trust_env is False)
        # Credentials are never attached to a host outside credential_hosts.
        client2, calls2, tls2, _ = self.make_client(script=[response_bytes(body)])
        media_policy = EndpointPolicy(
            hosts=frozenset({'media.example.invalid'}),
            path_patterns=(re.compile('/v1/search'),),
            credential_hosts=frozenset({'api.example.invalid'}),
        )
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client2, host='media.example.invalid', policy=media_policy,
                         credential='secret', credential_scheme='bearer')
        self.assertEqual(ctx.exception.code, 'invalid_request')
        self.assertEqual(calls2, [])

    def test_chunked_exact_cap_and_cap_plus_one_rejected(self):
        client, _, _, _ = self.make_client(script=[response_bytes(b'{"x":1}', chunked=True)])
        resp = self.request(client)
        self.assertEqual(resp.body, b'{"x":1}')
        # Exact content-length cap accepted.
        cap = ch.MAX_BYTES_BY_KIND['metadata']
        body = b'a' * cap
        client, _, _, _ = self.make_client(script=[response_bytes(body)])
        resp = self.request(client)
        self.assertEqual(len(resp.body), cap)
        # Declared length > cap rejected before reading body.
        client, _, _, _ = self.make_client(script=[response_bytes(b'', headers=[
            ('Content-Type', 'application/json'), ('Content-Length', str(cap + 1))])])
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client)
        self.assertEqual(ctx.exception.code, 'invalid_upstream')
        # Chunked cap+1 overflows during streaming.
        big = b'a' * (cap + 1)
        client, _, _, _ = self.make_client(script=[response_bytes(big, chunked=True)])
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client)
        self.assertEqual(ctx.exception.code, 'invalid_upstream')

    def test_redirects_rejected_with_zero_follow(self):
        for status in ('301 Moved Permanently', '302 Found', '307 Temporary Redirect', '308 Permanent Redirect'):
            with self.subTest(status=status):
                FakeRawSocket.instances = []
                raw = response_bytes(b'', status=status, headers=[
                    ('Location', 'https://evil.example.invalid/'), ('Content-Length', '0')])
                client, calls, _, factory = self.make_client(script=[raw])
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client)
                self.assertEqual(ctx.exception.code, 'redirect')
                self.assertEqual(len(calls), 1)
                self.assertEqual(len(FakeRawSocket.instances), 1)

    def test_ssrf_private_metadata_mapped_ula_cgnat_mixed_and_empty(self):
        bad_answers = [
            ['127.0.0.1'], ['10.0.0.5'], ['172.16.0.1'], ['192.168.1.1'],
            ['169.254.169.254'], ['100.64.0.1'], ['0.0.0.0'], ['224.0.0.1'],
            ['::1'], ['::ffff:127.0.0.1'], ['::ffff:169.254.169.254'],
            ['fc00::1'], ['fd12::1'], ['fe80::1'], ['::'],
            [PUBLIC_IP, '127.0.0.1'], [], ['not-an-ip'], ['999.1.1.1'],
        ]
        for ips in bad_answers:
            with self.subTest(ips=ips):
                client, calls, tls, factory = self.make_client(resolver_ips=ips)
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client)
                self.assertIn(ctx.exception.code, ('ssrf', 'transport'))
                self.assertEqual(len(calls), 1)
                self.assertEqual(FakeRawSocket.instances, [])
                self.assertEqual(tls.server_names, [])

    def test_rebinding_single_resolution_and_peer_mismatch(self):
        client, calls, tls, factory = self.make_client(script=[response_bytes()])
        self.request(client)
        # Only one DNS lookup; socket connected only to that numeric IP.
        self.assertEqual(len(calls), 1)
        self.assertEqual(FakeRawSocket.instances[0].connected, [(PUBLIC_IP, 443)])
        # A peer returning a different IP is rejected even if public.
        client, calls, tls, factory = self.make_client(
            script=[response_bytes()], peer_override=OTHER_PUBLIC_IP)
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client)
        self.assertEqual(ctx.exception.code, 'ssrf')
        self.assertEqual(len(calls), 1)

    def test_destination_path_host_suffix_traversal_and_encoding_rejected(self):
        client, calls, _, _ = self.make_client()
        for host, path in [
            ('api.example.invalid.evil', '/v1/search'),
            ('API.example.invalid', '/v1/search'),
            ('api.example.invalid:443', '/v1/search'),
            ('user@api.example.invalid', '/v1/search'),
            ('api.example.invalid', '/v1/search?x=1'),
            ('api.example.invalid', '/v1/search#frag'),
            ('api.example.invalid', '/v1/%2e%2e/search'),
            ('api.example.invalid', '/v1/../v1/search'),
            ('api.example.invalid', '/v1//search'),
            ('api.example.invalid', '/v1/search\\evil'),
            ('api.example.invalid', '/v1/other'),
            ('api.example.invalid', '/v1/search/extra'),
        ]:
            with self.subTest(host=host, path=path):
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client, host=host, path=path)
                self.assertEqual(ctx.exception.code, 'invalid_request')
        self.assertEqual(calls, [])
        # Invalid parameter names/controls rejected.
        for params in ([('Query', 'x')], [('query', 'bad\x00value')], [('query', 'x'), ('bad key', 'y')],
                       'not-a-list'):
            with self.subTest(params=params):
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client, params=params)
                self.assertEqual(ctx.exception.code, 'invalid_request')
        # Allowed query params are app-owned and encoded after validation.
        client, _, _, _ = self.make_client(script=[response_bytes()])
        resp = self.request(client, params=[('query', 'a&b=c')])
        self.assertEqual(resp.status, 200)
        text = FakeRawSocket.instances[-1].sent.decode('ascii')
        self.assertTrue(text.startswith('GET /v1/search?query=a%26b%3Dc HTTP/1.1'))

    def test_framing_compression_duplicate_headers_and_bad_status_rejected(self):
        good_body = b'{"ok":true}'
        cases = [
            response_bytes(good_body, extra=b'trailing'),
            response_bytes(b'', headers=[('Content-Type', 'application/json'),
                                         ('Content-Length', '2'), ('Transfer-Encoding', 'chunked')]),
            response_bytes(b'', headers=[('Content-Type', 'application/json'),
                                         ('Content-Length', '2'), ('Content-Length', '2')]),
            response_bytes(b'ab', headers=[('Content-Type', 'application/json'),
                                           ('Content-Encoding', 'gzip'), ('Content-Length', '2')]),
            response_bytes(b'ab', headers=[('Content-Type', 'application/json'),
                                           ('Content-Encoding', 'br'), ('Content-Length', '2')]),
            response_bytes(b'', status='403 Forbidden', headers=[('Content-Length', '0')]),
            response_bytes(b'', status='500 Internal Server Error', headers=[('Content-Length', '0')]),
            response_bytes(b'abc', headers=[('Content-Type', 'application/json'),
                                            ('Content-Length', '99')]),
            response_bytes(b'', headers=[('Content-Type', 'application/json'),
                                         ('Transfer-Encoding', 'gzip')]),
            b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nBadHeader\r\n\r\n{}',
            b'not-http\r\n\r\n',
            b'',
        ]
        for raw in cases:
            with self.subTest(raw=raw[:60]):
                client, _, _, _ = self.make_client(script=[raw])
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client)
                self.assertIn(ctx.exception.code, ('invalid_upstream', 'timeout'))

    def test_rate_limit_cooldown_respected_without_retry_storm(self):
        raw = response_bytes(b'', status='429 Too Many Requests', headers=[
            ('Retry-After', '7'), ('Content-Length', '0')])
        client, calls, _, factory = self.make_client(script=[raw])
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client)
        self.assertEqual(ctx.exception.code, 'rate_limited')
        self.assertEqual(ctx.exception.retry_after, 7)
        self.assertFalse(ctx.exception.local_cooldown)
        self.assertGreater(client.cooldown_remaining('pexels'), 0)
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client)
        self.assertEqual(ctx.exception.code, 'rate_limited')
        self.assertTrue(ctx.exception.local_cooldown)
        self.assertEqual(ctx.exception.retry_after is None, False)
        # Cooldown short-circuits before DNS/socket.
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(FakeRawSocket.instances), 1)
        # Different provider unaffected by pexels cooldown.
        raw2 = response_bytes()
        client2, calls2, _, _ = self.make_client(script=[raw2])
        client2._cooldown['pexels'] = time.monotonic() + 30
        resp = client2.request(
            provider='unsplash', host='api.example.invalid', path='/v1/search',
            params=[('query', 'x')], policy=POLICY, kind='metadata', user_key='u',
        )
        self.assertEqual(resp.status, 200)
        self.assertEqual(len(calls2), 1)

    def test_timeouts_slow_dns_and_trickle(self):
        with patch.dict(ch.TOTAL_DEADLINES, {'metadata': 0.08}):
            client, calls, _, _ = self.make_client(resolver_delay=0.25)
            started = time.monotonic()
            with self.assertRaises(CoverHttpError) as ctx:
                self.request(client)
            self.assertEqual(ctx.exception.code, 'timeout')
            self.assertLess(time.monotonic() - started, 0.6)
            self.assertEqual(len(calls), 1)
        def slow_recv(sock):
            time.sleep(0.25)
        with patch.dict(ch.TOTAL_DEADLINES, {'metadata': 0.08}):
            client, _, _, _ = self.make_client(recv_hook=slow_recv, script=[b'HTTP/1.1 200 OK\r\n'])
            with self.assertRaises(CoverHttpError) as ctx:
                self.request(client)
            self.assertEqual(ctx.exception.code, 'timeout')

    def test_tls_context_strictness_and_wrap_failure(self):
        for kwargs in (
            {'check_hostname': False},
            {'verify_mode': None},
            {'verify_mode': 0},
            {'minimum_version': ssl.TLSVersion.TLSv1},
            {'minimum_version': None},
            {'wrap_none': True},
        ):
            with self.subTest(kwargs=kwargs):
                tls = FakeTLSContext(**kwargs)
                client, calls, _, _ = self.make_client(tls=tls, script=[response_bytes()])
                with self.assertRaises(CoverHttpError) as ctx:
                    self.request(client)
                self.assertEqual(ctx.exception.code, 'transport')
                self.assertEqual(len(calls), 1)
        # wrap_socket receives original hostname for SNI/certificate verification.
        tls = FakeTLSContext()
        client, _, _, _ = self.make_client(tls=tls, script=[response_bytes()])
        self.request(client)
        self.assertEqual(tls.server_names, ['api.example.invalid'])

    def test_bounded_parallelism_global_and_per_user(self):
        entered = threading.Event()
        release = threading.Event()

        def block(sock):
            entered.set()
            release.wait(2)

        client, calls, _, _ = self.make_client(script=[response_bytes()], recv_hook=block,
                                               max_global=1, max_per_user=1)
        results = []
        def first():
            try:
                results.append(('ok', self.request(client, user_key='u1')))
            except CoverHttpError as exc:
                results.append(('err', exc.code))
        thread = threading.Thread(target=first)
        thread.start()
        self.assertTrue(entered.wait(2))
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client, user_key='u2')
        self.assertEqual(ctx.exception.code, 'busy')
        self.assertEqual(len(calls), 1)
        release.set()
        thread.join(2)
        self.assertEqual(results[0][0], 'ok')
        # Per-user limit 2 within global 4.
        client, _, _, _ = self.make_client(script=[response_bytes()], recv_hook=block, max_global=4, max_per_user=1)
        entered.clear()
        release.clear()
        results = []
        thread = threading.Thread(target=first)
        thread.start()
        self.assertTrue(entered.wait(2))
        with self.assertRaises(CoverHttpError) as ctx:
            self.request(client, user_key='u1')
        self.assertEqual(ctx.exception.code, 'busy')
        release.set()
        thread.join(2)


if __name__ == '__main__':
    unittest.main()
