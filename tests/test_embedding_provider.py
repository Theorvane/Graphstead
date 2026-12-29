"""Isolated SQL + synthetic TLS tests for the external embedding provider slice.

No live network, paid API, Docker, or external host is contacted. PostgreSQL is
a disposable Unix-socket cluster owned by the fixture and cleaned up completely.
"""
from __future__ import annotations

import contextlib
import json
import math
import os
import pathlib
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException
from psycopg.errors import CheckViolation

from app import embedding_api, generation_service, index_generations, read_service, store, worker, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.domain.knowledge import digest
from app.infra import embedding_provider as provider
from app.llm.embedding_config import EXTERNAL_BACKEND, MINILM_BACKEND
from app.llm.local_custody import (
    MASTER_KEY_ENV,
    PREVIOUS_MASTER_KEY_ENV,
    decrypt_secret,
    encrypt_secret,
    scrub_bytearray,
)
from app.llm.security import SecurityError
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture

PREFERENCES = {
    'object': 'embedding',
    'dimension': 384,
}


def _make_certificates(root: pathlib.Path):
    now = datetime.now(timezone.utc)
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca_name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, 'Graphstead Synthetic Test CA')])
    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(ca_key, hashes.SHA256())
    )
    srv_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    srv_name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, 'router.invalid')])
    srv_cert = (
        x509.CertificateBuilder()
        .subject_name(srv_name)
        .issuer_name(ca_name)
        .public_key(srv_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=2))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName('router.invalid')]), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(ca_key, hashes.SHA256())
    )
    ca_file = root / 'ca.pem'
    cert_file = root / 'server.pem'
    key_file = root / 'server.key'
    ca_file.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
    cert_file.write_bytes(srv_cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        srv_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    return str(ca_file), str(cert_file), str(key_file)


def _split_request(raw: bytes):
    head, sep, body = raw.partition(b'\r\n\r\n')
    lines = head.split(b'\r\n')
    request_line = lines[0].decode('iso-8859-1') if lines else ''
    headers = {}
    for line in lines[1:]:
        if b':' in line:
            key, value = line.split(b':', 1)
            headers[key.decode('iso-8859-1').lower()] = value.decode('iso-8859-1').strip()
    payload = {}
    if sep and body:
        try:
            payload = json.loads(body.decode('utf-8'))
        except Exception:
            payload = {}
    return request_line, headers, body, payload


def _http_response(status: int, body: bytes, headers: dict | None = None) -> bytes:
    reason = {200: 'OK', 302: 'Found', 500: 'Internal Server Error'}.get(status, 'Synthetic')
    lines = [f'HTTP/1.1 {status} {reason}', f'Content-Length: {len(body)}', 'Connection: close']
    for key, value in (headers or {}).items():
        lines.append(f'{key}: {value}')
    return ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii') + body


def _embedding_json(model: str, count: int, *, dimension: int = 384, mode: str = 'valid') -> bytes:
    if mode == 'valid':
        data = [
            {
                'object': 'embedding',
                'index': index,
                'embedding': [0.01 * ((index + 1) % 17) + 0.001] * dimension,
            }
            for index in range(count)
        ]
        return json.dumps({'object': 'list', 'model': model, 'data': data}).encode('utf-8')
    if mode == 'wrong_model':
        return _embedding_json('other-model', count, dimension=dimension)
    if mode == 'count':
        return _embedding_json(model, max(1, count - 1), dimension=dimension)
    if mode == 'duplicate_index':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        if len(payload['data']) >= 2:
            payload['data'][1]['index'] = payload['data'][0]['index']
        return json.dumps(payload).encode('utf-8')
    if mode == 'out_of_range':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][-1]['index'] = count + 5
        return json.dumps(payload).encode('utf-8')
    if mode == 'bool_index':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['index'] = True
        return json.dumps(payload).encode('utf-8')
    if mode in ('383', '385'):
        return _embedding_json(model, count, dimension=int(mode))
    if mode == 'bool_value':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['embedding'][0] = True
        return json.dumps(payload, allow_nan=True).encode('utf-8')
    if mode == 'nan':
        text = _embedding_json(model, count, dimension=dimension).decode('utf-8')
        payload = json.loads(text)
        payload['data'][0]['embedding'][0] = None
        # Replace only the first null placeholder with a raw JSON NaN token.
        return json.dumps(payload).replace('null', 'NaN', 1).encode('utf-8')
    if mode == 'inf':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['embedding'][0] = float('inf')
        return json.dumps(payload, allow_nan=True).encode('utf-8')
    if mode == 'zero_norm':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['embedding'] = [0.0] * dimension
        return json.dumps(payload).encode('utf-8')
    if mode == 'overflow':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['embedding'][0] = 1e39
        return json.dumps(payload).encode('utf-8')
    raise AssertionError(mode)


class _TlsMock:
    def __init__(self, certfile: str, keyfile: str):
        self.lock = threading.Lock()
        self.requests: list[bytes] = []
        self.sni: list[str | None] = []
        self.connections = 0
        self.handler = self.default_handler
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.load_cert_chain(certfile, keyfile)
        self.context.set_servername_callback(self._on_sni)
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(('127.0.0.1', 0))
        self.socket.listen(8)
        self.socket.settimeout(0.2)
        self.port = self.socket.getsockname()[1]
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _on_sni(self, sslobj, server_name, ctx):
        with self.lock:
            self.sni.append(server_name)

    def reset(self):
        with self.lock:
            self.requests.clear()
            self.sni.clear()
            self.connections = 0
        self.handler = self.default_handler

    def default_handler(self, request: bytes) -> bytes:
        _line, _headers, _body, payload = _split_request(request)
        model = payload.get('model', 'synthetic-embedding-model')
        count = len(payload.get('input', ['x']))
        return _http_response(200, _embedding_json(model, count))

    def _serve(self):
        while not self.stop.is_set():
            try:
                conn, _addr = self.socket.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self.lock:
                self.connections += 1
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn):
        tls = None
        try:
            conn.settimeout(2)
            tls = self.context.wrap_socket(conn, server_side=True)
            raw = bytearray()
            while b'\r\n\r\n' not in raw:
                chunk = tls.recv(65536)
                if not chunk:
                    break
                raw.extend(chunk)
            header_end = raw.find(b'\r\n\r\n')
            if header_end >= 0:
                head = bytes(raw[:header_end]).decode('iso-8859-1')
                length = 0
                for line in head.split('\r\n')[1:]:
                    if line.lower().startswith('content-length:'):
                        length = int(line.split(':', 1)[1].strip())
                while len(raw) - (header_end + 4) < length:
                    chunk = tls.recv(65536)
                    if not chunk:
                        break
                    raw.extend(chunk)
            request = bytes(raw)
            with self.lock:
                self.requests.append(request)
            response = self.handler(request)
            if response is not None:
                tls.sendall(response)
        except Exception:
            pass
        finally:
            if tls is not None:
                try:
                    tls.close()
                except Exception:
                    pass
            try:
                conn.close()
            except Exception:
                pass

    def close(self):
        self.stop.set()
        try:
            self.socket.close()
        except Exception:
            pass
        self.thread.join(2)


class _BridgeSocket(socket.socket):
    """Test-only socket bridge: pinned public IP check routes TCP to loopback."""

    def __init__(self, loopback_port: int, expected_ip: str = '93.184.216.34'):
        super().__init__(socket.AF_INET, socket.SOCK_STREAM)
        self._loopback_port = loopback_port
        self._expected_ip = expected_ip
        self._logical_peer = None
        self.requested = None

    def connect(self, address):
        if address[0] != self._expected_ip:
            raise AssertionError(f'unexpected pin {address[0]}')
        self.requested = tuple(address)
        super().connect(('127.0.0.1', self._loopback_port))
        self._logical_peer = (address[0], address[1])

    def getpeername(self):
        if self._logical_peer is not None:
            return self._logical_peer
        return super().getpeername()


class _TlsFixture:
    def __init__(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix='graphstead-embedding-provider-'))
        self.ca_file, self.cert_file, self.key_file = _make_certificates(self.root)
        self.server = _TlsMock(self.cert_file, self.key_file)

    def client_factory(self):
        def factory():
            context = ssl.create_default_context(cafile=self.ca_file)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.check_hostname = True
            context.verify_mode = ssl.CERT_REQUIRED
            return provider._PinnedTLSContext(context)
        return factory

    def socket_factory(self):
        sockets = []
        def factory():
            raw = _BridgeSocket(self.server.port)
            sockets.append(raw)
            return provider._SocketProxy(raw, time.monotonic() + provider.TOTAL_TIMEOUT)
        factory.sockets = sockets
        return factory

    def close(self):
        self.server.close()
        shutil.rmtree(self.root, ignore_errors=True)


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'isolated PostgreSQL fixture requires explicit opt-in')
class EmbeddingProviderSQL(fixture._KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.previous_flag = os.environ.pop('LIVE_EMBEDDING_HTTP_ENABLED', None)
        self.key = Fernet.generate_key().decode('ascii')
        self.patches.enter_context(patch.dict(os.environ, {MASTER_KEY_ENV: self.key}))
        self.tls = _TlsFixture()
        self.server = self.tls.server
        self.resolver_calls = []
        self.note = self.note_row()
        self._configure()

    def tearDown(self):
        try:
            self.tls.close()
        finally:
            if self.previous_flag is None:
                os.environ.pop('LIVE_EMBEDDING_HTTP_ENABLED', None)
            else:
                os.environ['LIVE_EMBEDDING_HTTP_ENABLED'] = self.previous_flag
            super().tearDown()

    def resolver(self, host, port):
        self.resolver_calls.append((host, port))
        return ['93.184.216.34']

    def note_row(self):
        with self.db() as c:
            return c.execute('SELECT * FROM notes WHERE id=%s', (self.nid,)).fetchone()

    def enable_flag(self, value='1'):
        return patch.dict(os.environ, {'LIVE_EMBEDDING_HTTP_ENABLED': value})

    def clear_config(self):
        with self.db() as c:
            c.execute('DELETE FROM embedding_egress_events')
            c.execute('DELETE FROM embedding_consents')
            c.execute('DELETE FROM embedding_settings')
            c.execute('DELETE FROM embedding_approvals')

    def _configure(self, *, provider_name='iamrouter', model='synthetic-embedding-model',
                   base_url='https://router.invalid/v1', tokenizer='a' * 64,
                   allow_loopback=False, secret='synthetic-secret-key',
                   envelope=None, destination_url=None, approved=True,
                   revoked=False, expires_seconds=3600, requests_per_minute=60,
                   bytes_per_day=1048576, policy_version=1, config_version=1,
                   consent_version=1, consent_expires_seconds=3600,
                   consent_revoked=False, create_consent=True):
        self.clear_config()
        approval_id = str(uuid.uuid4())
        destination = destination_url or (base_url.rstrip('/') + '/embeddings')
        if envelope is None:
            envelope = encrypt_secret(bytearray(secret.encode('utf-8')), version=1)
        now = datetime.now(timezone.utc)
        with self.db() as c:
            c.execute(
                '''INSERT INTO embedding_approvals(
                     id,destination_url,provider,model,tokenizer_sha256,policy_version,
                     approved,expires_at,revoked_at,requests_per_minute,bytes_per_day
                   ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
                (
                    approval_id, destination, provider_name, model, tokenizer,
                    policy_version, approved, now + timedelta(seconds=expires_seconds),
                    now if revoked else None, requests_per_minute, bytes_per_day,
                ),
            )
            if allow_loopback and not base_url.startswith('https://localhost'):
                # Loopback destinations are kept valid only for explicit rejection tests.
                pass
            c.execute(
                '''INSERT INTO embedding_settings(
                     workspace_id,backend,external_enabled,provider,base_url,model,dimension,
                     api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,
                     allow_loopback,approval_id,config_version,updated_by
                   ) VALUES(%s,%s,true,%s,%s,%s,384,%s,%s,%s,true,%s,%s,%s,%s)''',
                (
                    DEFAULT, EXTERNAL_BACKEND, provider_name, base_url, model,
                    envelope.ciphertext, envelope.version, envelope.key_id,
                    allow_loopback, approval_id, config_version, OWNER,
                ),
            )
            if create_consent:
                note = self.note_row()
                c.execute(
                    '''INSERT INTO embedding_consents(
                         workspace_id,note_id,revision,content_sha256,approval_id,model,
                         policy_version,config_version,consent_version,granted_by,
                         explicit_confirmation,expires_at,revoked_at
                       ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
                    (
                        DEFAULT, note['id'], note['rev'], digest(note['body']),
                        approval_id, model, policy_version, config_version,
                        consent_version, OWNER,
                        'REVOKE_SOURCE_EGRESS' if consent_revoked else 'ALLOW_SOURCE_EGRESS',
                        now + timedelta(seconds=consent_expires_seconds),
                        now if consent_revoked else None,
                    ),
                )
        self.approval_id = approval_id
        self.model = model
        self.base_url = base_url
        self.note = self.note_row()

    def call(self, texts=('alpha synthetic text', 'beta synthetic text'), *, sources=None, **overrides):
        options = {
            'connection_factory': self.db,
            'resolver': self.resolver,
        }
        if 'socket_factory' not in overrides:
            self.bridge = self.tls.socket_factory()
            options['socket_factory'] = self.bridge
        if 'tls_context_factory' not in overrides:
            self.client_tls = self.tls.client_factory()
            options['tls_context_factory'] = self.client_tls
        options.update(overrides)
        refs = sources if sources is not None else [provider.source_ref(self.note_row())]
        return provider.embed_workspace_texts(
            DEFAULT, list(texts), sources=refs, **options,
        )

    def drain(self):
        self.due()
        for _ in range(50):
            if not worker.tick():
                return
        self.fail('fixture queue did not drain')

    def head(self):
        with self.db() as c:
            return str(index_generations.active(c, DEFAULT)['id'])

    def test_migration_39_fresh_upgrade_from_38_and_idempotence(self):
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=39').fetchone()['n'], 1,
            )
            for table in ('embedding_approvals', 'embedding_consents', 'embedding_egress_events'):
                self.assertEqual(
                    c.execute('SELECT to_regclass(%s) AS t', (table,)).fetchone()['t'], table,
                )
            columns = {
                row['column_name'] for row in c.execute(
                    '''SELECT column_name FROM information_schema.columns
                       WHERE table_schema=current_schema() AND table_name='embedding_settings' ''',
                ).fetchall()
            }
            self.assertTrue({'approval_id', 'config_version'} <= columns)
            for table in ('embedding_approvals', 'embedding_consents', 'embedding_settings'):
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                        "AND tgrelid=%s::regclass", (table,),
                    ).fetchone()['n'], 1,
                )

        self.clear_config()
        with self.db() as c:
            c.execute('DROP TRIGGER access_changed ON embedding_consents')
            c.execute('DROP TRIGGER access_changed ON embedding_approvals')
            c.execute('DROP TABLE embedding_consents, embedding_egress_events')
            c.execute('ALTER TABLE embedding_settings DROP COLUMN approval_id, DROP COLUMN config_version')
            c.execute('DROP TABLE embedding_approvals')
            c.execute('DELETE FROM schema_migrations WHERE version=39')
            # Legacy migration-38 external row preserved by the upgrade.
            c.execute(
                '''INSERT INTO embedding_settings(
                     workspace_id,backend,external_enabled,provider,base_url,model,dimension,
                     api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,allow_loopback
                   ) VALUES(%s,%s,true,%s,%s,%s,1024,%s,1,%s,true,false)''',
                (DEFAULT, EXTERNAL_BACKEND, 'iamrouter', 'https://router.invalid/v1',
                 'legacy-model', 'enc:v1:legacy', 'sha256:0123456789abcdef'),
            )
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=39').fetchone()['n'], 1,
            )
            legacy = c.execute('SELECT * FROM embedding_settings WHERE workspace_id=%s', (DEFAULT,)).fetchone()
            self.assertEqual(legacy['dimension'], 1024)
            self.assertEqual(legacy['config_version'], 1)
            self.assertIsNone(legacy['approval_id'])
        # Incompatible legacy dimension is rejected without DNS or network calls.
        self.resolver_calls.clear()
        bridge = self.tls.socket_factory()
        with self.enable_flag():
            with self.assertRaises(SecurityError) as caught:
                provider.embed_workspace_texts(
                    DEFAULT, ['synthetic'], sources=[provider.source_ref(self.note_row())],
                    connection_factory=self.db, resolver=self.resolver,
                    socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                )
        self.assertEqual(caught.exception.code, 'dimension')
        self.assertEqual(self.resolver_calls, [])
        self.assertEqual(bridge.sockets, [])
        self.assertEqual(self.server.requests, [])

    def test_default_off_and_policy_denials_zero_dns_or_network(self):
        # Literal "1" is the only value that can ever leave the process.
        for value in (None, '', '0', 'true', 'yes', ' 1', '1 '):
            with self.subTest(flag=value):
                if value is None:
                    context = patch.dict(os.environ, {}, clear=False)
                else:
                    context = self.enable_flag(value)
                with context:
                    if value is None:
                        os.environ.pop('LIVE_EMBEDDING_HTTP_ENABLED', None)
                    self.resolver_calls.clear()
                    bridge = self.tls.socket_factory()
                    with self.assertRaises(SecurityError) as caught:
                        provider.embed_workspace_texts(
                            DEFAULT, ['synthetic'], sources=[provider.source_ref(self.note_row())],
                            connection_factory=self.db, resolver=self.resolver,
                            socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                        )
                    self.assertEqual(caught.exception.code, 'slot_disabled')
                    self.assertEqual(self.resolver_calls, [])
                    self.assertEqual(bridge.sockets, [])
                    self.assertEqual(self.server.requests, [])

        def assert_no_egress(error_code, **configure):
            self.server.reset()
            self.resolver_calls.clear()
            bridge = self.tls.socket_factory()
            with self.enable_flag():
                with self.assertRaises(SecurityError) as caught:
                    provider.embed_workspace_texts(
                        DEFAULT, ['synthetic'], sources=[provider.source_ref(self.note_row())],
                        connection_factory=self.db, resolver=self.resolver,
                        socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                    )
            self.assertEqual(caught.exception.code, error_code)
            self.assertEqual(self.resolver_calls, [])
            self.assertEqual(bridge.sockets, [])
            self.assertEqual(self.server.requests, [])

        # Missing consent.
        self._configure(create_consent=False)
        assert_no_egress('consent')
        # Expired consent.
        self._configure(consent_expires_seconds=-5)
        assert_no_egress('consent')
        # Latest consent revoked (latest version wins).
        self._configure(consent_revoked=True)
        assert_no_egress('revoked')
        # Config version invalidates prior consent.
        self._configure(config_version=2)
        with self.db() as c:
            c.execute('UPDATE embedding_consents SET config_version=1')
        assert_no_egress('consent')
        # Approval revoked / expired / unapproved.
        self._configure(revoked=True)
        assert_no_egress('revoked')
        self._configure(expires_seconds=-5)
        assert_no_egress('consent')
        self._configure(approved=False)
        assert_no_egress('consent')

    def test_pinned_transport_tls_sni_peer_key_scrub_and_audit(self):
        tracked = []
        original = decrypt_secret
        def tracking(envelope):
            buffer = original(envelope)
            tracked.append(buffer)
            return buffer
        with self.enable_flag():
            with patch.object(provider, 'decrypt_secret', side_effect=tracking):
                vectors = self.call(['first synthetic input', 'second synthetic input'])
        self.assertEqual(len(vectors), 2)
        self.assertTrue(all(len(vector) == 384 for vector in vectors))
        self.assertTrue(all(math.isfinite(x) for vector in vectors for x in vector))
        self.assertEqual(self.resolver_calls, [('router.invalid', 443)])
        self.assertEqual(self.server.sni, ['router.invalid'])
        self.assertEqual(len(self.bridge.sockets), 1)
        raw = self.bridge.sockets[0]
        self.assertEqual(raw.requested, ('93.184.216.34', 443))
        self.assertEqual(self.server.connections, 1)
        self.assertEqual(len(self.server.requests), 1)
        request_line, headers, body, payload = _split_request(self.server.requests[0])
        self.assertEqual(request_line, 'POST /v1/embeddings HTTP/1.1')
        self.assertEqual(headers['host'], 'router.invalid')
        self.assertEqual(headers['authorization'], 'Bearer synthetic-secret-key')
        self.assertEqual(payload, {'model': self.model, 'input': ['first synthetic input', 'second synthetic input']})
        # Mutable key buffer is scrubbed after dispatch and no secret is stored.
        self.assertTrue(tracked)
        for buffer in tracked:
            self.assertEqual(buffer, bytearray(len(buffer)))
        with self.db() as c:
            events = c.execute('SELECT * FROM embedding_egress_events').fetchall()
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]['outcome'], 'allow')
            self.assertEqual(events[0]['reason'], 'ok')
            self.assertEqual([str(x) for x in events[0]['source_ids']], [self.nid])
            self.assertGreater(events[0]['bytes'], 0)
            self.assertNotIn('synthetic-secret-key', json.dumps(dict(events[0]), default=str))
            self.assertNotIn('first synthetic input', json.dumps(dict(events[0]), default=str))

    def test_mixed_dns_and_loopback_rejected_before_connect(self):
        with self.enable_flag():
            # Mixed public + loopback DNS answer fails closed.
            bridge = self.tls.socket_factory()
            with self.assertRaises(SecurityError) as caught:
                self.call(socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                          resolver=lambda host, port: ['93.184.216.34', '127.0.0.1'])
            self.assertEqual(caught.exception.code, 'ssrf')
            self.assertEqual(bridge.sockets, [])
            self.assertEqual(self.server.requests, [])

            # Metadata/private resolver answers fail closed too.
            for answer in (['127.0.0.1'], ['169.254.169.254'], ['10.0.0.1'], ['::ffff:127.0.0.1']):
                with self.subTest(answer=answer):
                    bridge = self.tls.socket_factory()
                    with self.assertRaises(SecurityError) as caught:
                        self.call(socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                                  resolver=lambda host, port, answer=answer: answer)
                    self.assertEqual(caught.exception.code, 'ssrf')
                    self.assertEqual(bridge.sockets, [])

            # Production resolver bound to loopback is rejected before socket creation.
            self.resolver_calls.clear()
            with patch.object(provider.socket, 'getaddrinfo', return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))]):
                with patch.object(provider.socket, 'socket', side_effect=AssertionError('connect attempted')):
                    with self.assertRaises(SecurityError) as caught:
                        provider.embed_workspace_texts(
                            DEFAULT, ['synthetic'], sources=[provider.source_ref(self.note_row())],
                            connection_factory=self.db,
                        )
            self.assertEqual(caught.exception.code, 'ssrf')

        # Loopback destination is rejected before DNS/socket even when legacy settings opt in.
        for base_url in ('https://localhost:8443/v1', 'https://127.0.0.1/v1'):
            with self.subTest(base_url=base_url):
                self._configure(base_url=base_url, allow_loopback=True)
                self.resolver_calls.clear()
                bridge = self.tls.socket_factory()
                with self.enable_flag():
                    with patch.object(provider.socket, 'socket', side_effect=AssertionError('connect attempted')):
                        with patch.object(provider.socket, 'getaddrinfo', side_effect=AssertionError('dns attempted')):
                            with self.assertRaises(SecurityError) as caught:
                                provider.embed_workspace_texts(
                                    DEFAULT, ['synthetic'], sources=[provider.source_ref(self.note_row())],
                                    connection_factory=self.db, resolver=self.resolver,
                                    socket_factory=bridge, tls_context_factory=self.tls.client_factory(),
                                )
                self.assertEqual(caught.exception.code, 'ssrf')
                self.assertEqual(self.resolver_calls, [])
                self.assertEqual(bridge.sockets, [])
                self.assertEqual(self.server.requests, [])

    def test_redirect_timeout_oversize_and_invalid_response_rejection(self):
        with self.enable_flag():
            # Redirect is rejected with exactly one attempt and no follow.
            self.server.reset()
            self.server.handler = lambda request: _http_response(
                302, b'', {'Location': 'https://evil.invalid/steal'},
            )
            with self.assertRaises(SecurityError) as caught:
                self.call()
            self.assertEqual(caught.exception.code, 'redirect')
            self.assertEqual(self.server.connections, 1)

            # Read timeout.
            self.server.reset()
            def slow(request):
                time.sleep(0.4)
                return _http_response(200, _embedding_json(self.model, 2))
            self.server.handler = slow
            with patch.object(provider, 'READ_TIMEOUT', 0.05):
                with self.assertRaises(SecurityError) as caught:
                    self.call()
            self.assertEqual(caught.exception.code, 'transport')
            self.assertEqual(self.server.connections, 1)

            # Oversize response (> 2 MiB).
            self.server.reset()
            oversize = b'x' * (provider.MAX_RESPONSE_BYTES + 64)
            self.server.handler = lambda request: _http_response(200, oversize)
            with self.assertRaises(SecurityError) as caught:
                self.call()
            self.assertEqual(caught.exception.code, 'transport')

            # Non-200 status.
            self.server.reset()
            self.server.handler = lambda request: _http_response(500, _embedding_json(self.model, 2))
            with self.assertRaises(SecurityError) as caught:
                self.call()
            self.assertEqual(caught.exception.code, 'transport')

            # Invalid response bodies abort the entire batch.
            cases = {
                'wrong_model': 'transport',
                'count': 'transport',
                'duplicate_index': 'transport',
                'out_of_range': 'transport',
                'bool_index': 'transport',
                '383': 'dimension',
                '385': 'dimension',
                'bool_value': 'dimension',
                'nan': 'transport',
                'inf': 'transport',
                'zero_norm': 'dimension',
                'overflow': 'dimension',
            }
            for mode, code in cases.items():
                with self.subTest(mode=mode):
                    self.server.reset()
                    self.server.handler = (
                        lambda request, mode=mode: _http_response(
                            200, _embedding_json(self.model, 2, mode=mode),
                        )
                    )
                    with self.assertRaises(SecurityError) as caught:
                        self.call()
                    self.assertEqual(caught.exception.code, code)
                    with self.db() as c:
                        outcomes = c.execute(
                            '''SELECT outcome, reason FROM embedding_egress_events
                               ORDER BY at DESC LIMIT 10''',
                        ).fetchall()
                    self.assertTrue(any(row['outcome'] == 'error' for row in outcomes))

    def test_key_rotation_missing_master_key_and_zero_network_on_custody_failure(self):
        old_key = Fernet.generate_key().decode('ascii')
        with patch.dict(os.environ, {MASTER_KEY_ENV: old_key}, clear=False):
            os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
            envelope = encrypt_secret(bytearray(b'rotated-secret-key'), version=1)
        self._configure(envelope=envelope)
        new_key = Fernet.generate_key().decode('ascii')
        with self.enable_flag():
            with patch.dict(os.environ, {MASTER_KEY_ENV: new_key, PREVIOUS_MASTER_KEY_ENV: old_key}, clear=False):
                vectors = self.call()
            self.assertEqual(len(vectors), 2)
            self.assertEqual(self.server.connections, 1)
            self.assertEqual(
                _split_request(self.server.requests[0])[1]['authorization'],
                'Bearer rotated-secret-key',
            )
            # Without the previous key, custody fails before DNS/network.
            self.server.reset()
            self.resolver_calls.clear()
            self.bridge = self.tls.socket_factory()
            with patch.dict(os.environ, {MASTER_KEY_ENV: new_key}, clear=False):
                os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
                with self.assertRaises(SecurityError) as caught:
                    self.call(socket_factory=self.bridge)
            self.assertEqual(caught.exception.code, 'custody')
            self.assertEqual(self.resolver_calls, [])
            self.assertEqual(self.bridge.sockets, [])
            self.assertEqual(self.server.requests, [])

    def test_atomic_quota_race_and_daily_budget(self):
        self._configure(requests_per_minute=1, bytes_per_day=1000000)
        self.server.reset()
        self.resolver_calls.clear()
        barrier = threading.Barrier(2)
        outcomes = []
        errors = []
        lock = threading.Lock()
        bridge_holder = []

        def run():
            bridge = self.tls.socket_factory()
            with lock:
                bridge_holder.append(bridge)
            try:
                barrier.wait(5)
                result = self.call(socket_factory=bridge, tls_context_factory=self.tls.client_factory())
                with lock:
                    outcomes.append(result)
            except BaseException as error:
                with lock:
                    errors.append(error)

        with self.enable_flag():
            threads = [threading.Thread(target=run) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(10)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(len(outcomes), 1)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], SecurityError)
        self.assertEqual(self.server.connections, 1)
        self.assertEqual(sum(len(bridge.sockets) for bridge in bridge_holder), 1)
        with self.db() as c:
            rows = c.execute('SELECT * FROM embedding_egress_events').fetchall()
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM embedding_egress_events WHERE outcome='allow'",
                ).fetchone()['n'], 1,
            )
            self.assertTrue(any(row['outcome'] == 'deny' for row in rows))

        # Daily byte budget denial: no connect and deny audit stored.
        self._configure(requests_per_minute=60, bytes_per_day=10)
        self.server.reset()
        bridge = self.tls.socket_factory()
        with self.enable_flag():
            with self.assertRaises(SecurityError) as caught:
                self.call(socket_factory=bridge, tls_context_factory=self.tls.client_factory())
        self.assertEqual(caught.exception.code, 'consent')
        self.assertEqual(self.server.connections, 0)
        self.assertEqual(bridge.sockets, [])
        with self.db() as c:
            self.assertTrue(
                c.execute("SELECT 1 FROM embedding_egress_events WHERE outcome='deny'").fetchone(),
            )

    def test_worker_never_substitutes_local_or_mixes_generations(self):
        self.clear_config()
        self.drain()  # Establish a local MiniLM active generation.
        self._configure()
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (self.nid,)).fetchone()
        store.save(note['title'], note['body'] + '\r\nExternal edit', self.nid, note['rev'], scope=self.scope)
        self.note = self.note_row()
        self.server.reset()
        self.resolver_calls.clear()
        bridge = self.tls.socket_factory()
        with self.enable_flag():
            with patch.object(provider, '_default_socket_factory', bridge), \
                    patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                    patch.object(provider, '_default_resolver', self.resolver), \
                    patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                    patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
                self.due()
                self.assertTrue(worker.tick())
        # No staging generation exists, so external work fails closed without egress.
        self.assertEqual(self.server.requests, [])
        self.assertEqual(bridge.sockets, [])
        self.assertEqual(self.resolver_calls, [])
        with self.db() as c:
            job = c.execute('SELECT * FROM jobs WHERE note_id=%s', (self.nid,)).fetchone()
            self.assertIsNotNone(job)
            self.assertEqual(job['attempts'], 1)
            self.assertEqual(job['error'], 'projection_failed')
            active = index_generations.active(c, DEFAULT)
            self.assertEqual(active['model_version'], 'fixture-model-v1')
            self.assertEqual(
                {row['model_version'] for row in c.execute('SELECT model_version FROM knowledge_state')},
                {'fixture-model-v1'},
            )

    def test_worker_external_stage_publish_discard_and_rollback(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            state = provider.load_workspace_state(c, DEFAULT)
            fingerprint = state.model_version
        self.assertTrue(fingerprint and fingerprint.startswith('external_api:v1:sha256:'))
        bridge = self.tls.socket_factory()
        self.server.reset()
        with self.enable_flag():
            with patch.object(provider, '_default_socket_factory', bridge), \
                    patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                    patch.object(provider, '_default_resolver', self.resolver), \
                    patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                    patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')), \
                    patch.object(generation_service, 'embedding_version', side_effect=AssertionError('local fingerprint used')):
                built = generation_service.control({
                    'action': 'build', 'expected_active': original,
                    'batch_size': 32, 'model_version': fingerprint,
                }, self.scope)
                gid = built['generation_id']
                status = generation_service.status(self.scope)
                self.assertEqual(status['candidate_model_version'], fingerprint)
                self.assertEqual(status['local_model_versions'], {})
                self.due()
                self.assertEqual(worker.tick(), True)
                with self.db() as c:
                    self.assertFalse(c.execute('SELECT 1 FROM jobs').fetchone())
                    stage_chunks = c.execute(
                        'SELECT DISTINCT model_version FROM ' + index_generations.schema(gid) + '.retrieval_chunks',
                    ).fetchall()
                    self.assertEqual({row['model_version'] for row in stage_chunks}, {fingerprint})
                    self.assertEqual(
                        c.execute('SELECT model_version FROM knowledge_state').fetchone()['model_version'],
                        'fixture-model-v1',
                    )
                generation_service.control({
                    'action': 'publish', 'expected_active': original, 'generation_id': gid,
                }, self.scope)
        self.assertEqual(self.head(), gid)
        self.assertGreaterEqual(len(self.server.requests), 1)
        self.assertTrue(bridge.sockets)
        with self.db() as c:
            self.assertEqual(
                {row['model_version'] for row in c.execute('SELECT model_version FROM retrieval_chunks')},
                {fingerprint},
            )
            self.assertEqual(
                {row['model_version'] for row in c.execute('SELECT model_version FROM knowledge_state')},
                {fingerprint},
            )
        # GET search / MCP never use external egress for query embedding.
        before_requests = len(self.server.requests)
        with patch.object(read_service, 'embed', side_effect=AssertionError('external query embed attempted')), \
                patch.object(read_service, 'embedding_version', side_effect=AssertionError('local query fingerprint attempted')):
            with self.assertRaises(HTTPException) as unavailable:
                read_service.search_notes('First', 'semantic', self.scope)
            self.assertEqual(unavailable.exception.status_code, 503)
            hits = read_service.search_notes('First', 'hybrid', self.scope)
            self.assertIsInstance(hits, list)
        self.assertEqual(len(self.server.requests), before_requests)
        # Roll back to the complete retired local generation using the local model.
        generation_service.control({
            'action': 'rollback', 'expected_active': gid, 'generation_id': original,
        }, self.scope)
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(
                {row['model_version'] for row in c.execute('SELECT model_version FROM retrieval_chunks')},
                {'fixture-model-v1'},
            )

    def test_worker_discard_building_external_stage_requeues_sources(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        bridge = self.tls.socket_factory()
        self.server.reset()
        with self.enable_flag():
            with patch.object(provider, '_default_socket_factory', bridge), \
                    patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                    patch.object(provider, '_default_resolver', self.resolver), \
                    patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                    patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')), \
                    patch.object(generation_service, 'embedding_version', side_effect=AssertionError('local fingerprint used')):
                gid = generation_service.control({
                    'action': 'build', 'expected_active': original,
                    'batch_size': 32, 'model_version': fingerprint,
                }, self.scope)['generation_id']
                # Discard before any staging/egress: latest work is requeued for active.
                generation_service.control({
                    'action': 'discard', 'expected_active': original, 'generation_id': gid,
                }, self.scope)
                self.assertEqual(self.server.requests, [])
                with self.db() as c:
                    self.assertFalse(c.execute('SELECT 1 FROM index_generations WHERE id=%s', (gid,)).fetchone())
                    self.assertTrue(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
        self.assertEqual(self.head(), original)

    def test_generation_policy_denies_publish_after_revocation(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        bridge = self.tls.socket_factory()
        with self.enable_flag():
            with patch.object(provider, '_default_socket_factory', bridge), \
                    patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                    patch.object(provider, '_default_resolver', self.resolver), \
                    patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                    patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')), \
                    patch.object(generation_service, 'embedding_version', side_effect=AssertionError('local fingerprint used')):
                gid = generation_service.control({
                    'action': 'build', 'expected_active': original,
                    'batch_size': 32, 'model_version': fingerprint,
                }, self.scope)['generation_id']
                self.due()
                self.assertTrue(worker.tick())
        with self.db() as c:
            c.execute(
                '''INSERT INTO embedding_consents(
                     workspace_id,note_id,revision,content_sha256,approval_id,model,
                     policy_version,config_version,consent_version,granted_by,
                     explicit_confirmation,expires_at,revoked_at
                   ) VALUES(%s,%s,%s,%s,%s,%s,1,1,2,%s,'REVOKE_SOURCE_EGRESS',now(),now())''',
                (DEFAULT, self.nid, self.note['rev'], digest(self.note['body']),
                 self.approval_id, self.model, OWNER),
            )
        with self.assertRaises(HTTPException) as caught:
            generation_service.control({
                'action': 'publish', 'expected_active': original, 'generation_id': gid,
            }, self.scope)
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(self.head(), original)
        with self.db() as c:
            self.assertEqual(
                {row['model_version'] for row in c.execute('SELECT model_version FROM retrieval_chunks')},
                {'fixture-model-v1'},
            )

    def test_consent_api_round_trip_and_material_config_invalidation(self):
        self.drain()
        self.clear_config()
        app = FastAPI()
        embedding_api.register_embedding_api(app, lambda: None, lambda: None)
        routes = {route.name: route.endpoint for route in app.routes}
        self.patches.enter_context(patch.object(embedding_api, 'db', self.db))
        self.patches.enter_context(patch.object(workspace_api, 'db', self.db))
        viewer_id = '00000000-0000-0000-0000-000000000201'
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (viewer_id, 'consent-viewer'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, viewer_id))
        viewer = AccessScope(Principal(viewer_id, DEFAULT))
        # No settings yet: consent cannot be granted or fabricated.
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (self.nid,)).fetchone()
        with self.assertRaises(HTTPException) as caught:
            routes['update_embedding_consent'](
                str(self.nid),
                {'revision': note['rev'], 'content_sha256': digest(note['body']),
                 'explicit_confirmation': 'ALLOW_SOURCE_EGRESS'},
                {'scope': self.scope},
            )
        self.assertEqual(caught.exception.status_code, 409)

        self._configure(create_consent=False)
        stored = routes['update_embedding_consent'](
            str(self.nid),
            {'revision': note['rev'], 'content_sha256': digest(note['body']),
             'explicit_confirmation': 'ALLOW_SOURCE_EGRESS'},
            {'scope': self.scope},
        )
        self.assertTrue(stored['active'])
        self.assertEqual(stored['consent_version'], 1)
        self.assertEqual(stored['model'], self.model)
        fetched = routes['get_embedding_consent'](str(self.nid), {'scope': self.scope})
        self.assertTrue(fetched['active'])
        self.assertEqual(fetched['approval_id'], self.approval_id)
        for forbidden in (viewer,):
            with self.assertRaises(HTTPException) as denied:
                routes['get_embedding_consent'](str(self.nid), {'scope': forbidden})
            self.assertEqual(denied.exception.status_code, 403)
            with self.assertRaises(HTTPException) as denied:
                routes['update_embedding_consent'](
                    str(self.nid),
                    {'revision': note['rev'], 'content_sha256': digest(note['body']),
                     'explicit_confirmation': 'ALLOW_SOURCE_EGRESS'},
                    {'scope': forbidden},
                )
            self.assertEqual(denied.exception.status_code, 403)
        # Stale revision/hash and malformed confirmations are rejected.
        with self.assertRaises(HTTPException) as stale:
            routes['update_embedding_consent'](
                str(self.nid),
                {'revision': note['rev'] + 1, 'content_sha256': digest(note['body']),
                 'explicit_confirmation': 'ALLOW_SOURCE_EGRESS'},
                {'scope': self.scope},
            )
        self.assertEqual(stale.exception.status_code, 409)
        with self.assertRaises(HTTPException) as bad:
            routes['update_embedding_consent'](
                str(self.nid),
                {'revision': note['rev'], 'content_sha256': digest(note['body']),
                 'explicit_confirmation': 'YES'},
                {'scope': self.scope},
            )
        self.assertEqual(bad.exception.status_code, 400)
        # Revoke is recorded as a newer latest-only version.
        revoked = routes['update_embedding_consent'](
            str(self.nid),
            {'revision': note['rev'], 'content_sha256': digest(note['body']),
             'explicit_confirmation': 'REVOKE_SOURCE_EGRESS'},
            {'scope': self.scope},
        )
        self.assertFalse(revoked['active'])
        self.assertEqual(revoked['consent_version'], 2)
        self.assertIsNotNone(revoked['revoked_at'])
        # Material settings change bumps config_version and invalidates old grants.
        self._configure(create_consent=False)
        with self.db() as c:
            c.execute('UPDATE embedding_consents SET config_version=1')
        first = routes['update_embedding_consent'](
            str(self.nid),
            {'revision': note['rev'], 'content_sha256': digest(note['body']),
             'explicit_confirmation': 'ALLOW_SOURCE_EGRESS'},
            {'scope': self.scope},
        )
        self.assertEqual(first['approval_id'], self.approval_id)
        with self.db() as c:
            c.execute(
                "UPDATE embedding_approvals SET model='other-external-model' WHERE id=%s",
                (self.approval_id,),
            )
        approval2 = routes['update_embedding_settings']({
            'backend': EXTERNAL_BACKEND, 'external_enabled': True,
            'provider': 'iamrouter', 'base_url': self.base_url,
            'model': 'other-external-model', 'dimension': 384,
            'api_key': 'synthetic-second-secret', 'allow_loopback': False,
        }, {'scope': self.scope})
        self.assertEqual(approval2['config_version'], 2)
        stale_consent = routes['get_embedding_consent'](str(self.nid), {'scope': self.scope})
        self.assertFalse(stale_consent['active'])


if __name__ == '__main__':
    unittest.main()
