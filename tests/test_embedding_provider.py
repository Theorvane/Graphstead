"""Isolated SQL + synthetic TLS tests for the external embedding provider slice.

No live network, paid API, Docker, or external host is contacted. PostgreSQL is
a disposable Unix-socket cluster owned by the fixture and cleaned up completely.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import json
import logging
import math
import os
import pathlib
import secrets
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
from types import SimpleNamespace
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.fernet import Fernet
import httpx
from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.testclient import TestClient
from psycopg.errors import CheckViolation

from app import access, embedding_api, generation_service, index_generations, jev, knowledge_service, organization, read_service, store, worker, workspace_api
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

_MAIN = None


def _load_main():
    global _MAIN
    if _MAIN is None:
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main as main_mod
        _MAIN = main_mod
    return _MAIN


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
    if mode == 'underflow':
        payload = json.loads(_embedding_json(model, count, dimension=dimension))
        payload['data'][0]['embedding'] = [1e-46] * dimension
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
            return context
        return factory

    def socket_factory(self):
        sockets = []
        def factory(version=4):
            raw = _BridgeSocket(self.server.port)
            sockets.append(raw)
            return raw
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

    def publish_external_generation(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        gid = generation_service.control({
            'action': 'build', 'expected_active': original,
            'batch_size': 32, 'model_version': fingerprint,
        }, self.scope)['generation_id']
        self.due()
        self.server.reset()
        self.resolver_calls.clear()
        bridge = self.tls.socket_factory()
        with self.enable_flag(), \
                patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                patch.object(provider, '_default_resolver', self.resolver), \
                patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')), \
                patch.object(generation_service, 'embedding_version', side_effect=AssertionError('local fingerprint used')):
            self.assertTrue(worker.tick())
        generation_service.control({
            'action': 'publish', 'expected_active': original, 'generation_id': gid,
        }, self.scope)
        self.assertEqual(self.head(), gid)
        self.server.reset()
        self.resolver_calls.clear()
        self.external_gid = gid
        self.note = self.note_row()
        return gid, fingerprint

    def search_body(self, **changes):
        body = {
            'q': 'First', 'mode': 'semantic',
            'expected_active': self.external_gid,
            'approval_id': self.approval_id, 'model': self.model,
            'external_query_confirmed': True,
        }
        body.update(changes)
        return body

    @contextlib.contextmanager
    def vector_db(self):
        class VectorCompat:
            def __init__(self, inner):
                self.inner = inner

            def execute(self, sql, args=None):
                if '<=>' in sql:
                    sql = sql.replace(
                        'r.embedding <=> %s::vector',
                        'CASE WHEN r.embedding = %s::text THEN 0 ELSE 1 END',
                    )
                return self.inner.execute(sql, args)

            def __getattr__(self, name):
                return getattr(self.inner, name)

        with self.db() as raw:
            yield VectorCompat(raw)

    def search_main(self):
        main = _load_main()
        self.patches.enter_context(patch.object(main, 'db', self.vector_db))
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        return main

    def search_client(self, main, *, token=True, user_id=OWNER, wid=DEFAULT,
                      csrf='synthetic-csrf', session_csrf='synthetic-csrf', origin=None):
        session_token = secrets.token_hex(16)
        if token:
            with self.db() as c:
                c.execute(
                    "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 hour',%s)",
                    (main.digest(session_token), session_csrf, user_id),
                )
        client = TestClient(main.app, base_url=main.ORIGIN)
        self.addCleanup(client.close)
        if token:
            client.cookies.set('__Host-wiki', session_token)
        headers = {'X-Workspace-Id': wid}
        if origin is not False:
            headers['Origin'] = main.ORIGIN if origin is None else origin
        if csrf is not None:
            headers['X-CSRF'] = csrf
        client.headers.update(headers)
        return client

    @contextlib.contextmanager
    def query_transport(self, flag='1'):
        bridge = self.tls.socket_factory()
        with self.enable_flag(flag), \
                patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                patch.object(provider, '_default_resolver', self.resolver):
            yield bridge

    def paid_event_count(self):
        with self.db() as c:
            return c.execute(
                "SELECT count(*) AS n FROM embedding_egress_events "
                "WHERE outcome IN ('reserved','allow','error')",
            ).fetchone()['n']

    def assert_zero_query_egress(self, bridge, baseline_paid):
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.resolver_calls, [])
        self.assertEqual(bridge.sockets, [])
        self.assertEqual(self.paid_event_count(), baseline_paid)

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

    def test_peer_mismatch_stops_before_tls_handshake(self):
        with self.enable_flag(), patch.object(_BridgeSocket, 'getpeername', return_value=('127.0.0.1', 443)):
            with self.assertRaises(SecurityError) as caught:
                self.call()
        self.assertEqual(caught.exception.code, 'ssrf')
        self.assertEqual(self.server.sni, [])
        self.assertEqual(self.server.requests, [])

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
                'underflow': 'dimension',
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


    def _wait_dispatch_idle(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with provider._ADMISSION_LOCK:
                if not provider._ACTIVE_DISPATCHES:
                    return
            time.sleep(0.01)
        self.fail('external dispatch slot did not release')

    def _assert_zero_paid_dispatch(self, bridge):
        self.assertEqual(self.server.requests, [])
        self.assertEqual(bridge.sockets, [])
        with self.db() as c:
            reserved = c.execute(
                """SELECT count(*) AS n FROM embedding_egress_events
                   WHERE bytes > 0 AND outcome IN ('reserved','allow','error')""",
            ).fetchone()['n']
            self.assertEqual(reserved, 0)
            paid = c.execute(
                """SELECT count(*) AS n FROM embedding_egress_events
                   WHERE outcome IN ('reserved','allow','error')""",
            ).fetchone()['n']
            self.assertEqual(paid, 0)

    def _prepare_staged_external(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        gid = generation_service.control({
            'action': 'build', 'expected_active': original,
            'batch_size': 32, 'model_version': fingerprint,
        }, self.scope)['generation_id']
        self.due()
        self.note = self.note_row()
        self.server.reset()
        self.resolver_calls.clear()
        return original, gid, fingerprint

    def _paused_worker_thread(self, release, entered, bridge, outcome, *, worker_target=None):
        def run():
            try:
                outcome['value'] = (worker_target or worker.tick)()
            except BaseException as error:
                outcome['error'] = error

        def blocking_resolver(host, port):
            entered.set()
            if not release.wait(10):
                raise AssertionError('paused resolver deadline')
            return ['93.184.216.34']

        return run, blocking_resolver

    def _assert_final_work_denied_zero_paid(self, mutation, *, expected_cancelled=False):
        original, gid, _fingerprint = self._prepare_staged_external()
        entered = threading.Event()
        release = threading.Event()
        bridge = self.tls.socket_factory()
        outcome = {}
        run, blocking_resolver = self._paused_worker_thread(release, entered, bridge, outcome)
        with self.enable_flag(), \
                patch.object(provider, '_default_resolver', blocking_resolver), \
                patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(entered.wait(5), 'dispatch never reached DNS')
                mutation(original, gid)
                release.set()
                thread.join(5)
                self.assertFalse(thread.is_alive())
            finally:
                release.set()
                thread.join(2)
        self.assertIsNone(outcome.get('error'))
        self.assertTrue(outcome.get('value'))
        self._assert_zero_paid_dispatch(bridge)
        if expected_cancelled:
            with self.db() as c:
                job = c.execute('SELECT cancelled,error FROM jobs WHERE note_id=%s', (self.nid,)).fetchone()
                self.assertTrue(job['cancelled'])
                self.assertEqual(job['error'], 'cancelled')

    def test_expired_claim_preflight_failure_backs_off_only_observed_token(self):
        self._prepare_staged_external()
        expired = worker._external_preflight()
        self.due()
        self._configure(model='changed-model')
        self.assertTrue(worker.tick())
        self.assertFalse(worker.tick())
        with self.db() as c:
            job = c.execute("SELECT attempts,error,next_try>clock_timestamp() AS delayed FROM jobs").fetchone()
            self.assertEqual(job, {'attempts': 1, 'error': 'projection_failed', 'delayed': True})
            newer = 'claim:' + uuid.uuid4().hex
            c.execute("UPDATE jobs SET error=%s,next_try=clock_timestamp()+interval '60 seconds'", (newer,))
        for live in (True, False):
            if not live:
                self.due()
            worker._record_external_failure(self.nid, expired['wanted'], previous_error=expired['claim'])
            with self.db() as c:
                self.assertEqual(c.execute('SELECT attempts,error FROM jobs').fetchone(),
                                 {'attempts': 1, 'error': newer})

    def test_expired_older_revision_backs_off_after_promotion_rolls_back(self):
        self._prepare_staged_external()
        expired = worker._external_preflight()
        store.save(self.note['title'], 'revision two', self.nid, 1, scope=self.scope)
        with self.db() as c:
            c.execute("UPDATE jobs SET wanted=1,error=%s,next_try=clock_timestamp()-interval '1 second'",
                      (expired['claim'],))
        self._configure(model='changed-model')
        self.assertEqual(self.note['rev'], 2)
        self.assertTrue(worker.tick())
        with self.db() as c:
            job = c.execute("SELECT wanted,attempts,error,next_try>clock_timestamp() AS delayed FROM jobs").fetchone()
            self.assertEqual(job, {'wanted': 1, 'attempts': 1, 'error': 'projection_failed', 'delayed': True})
        self.assertFalse(worker.tick())

    def test_bulk_writers_leave_live_claim_and_lease_intact(self):
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main
        self._prepare_staged_external()
        worker._external_preflight()

        def lease():
            with self.db() as c:
                return c.execute('SELECT wanted,error,next_try FROM jobs WHERE note_id=%s', (self.nid,)).fetchone()

        original = lease()
        self.assertTrue(original['error'].startswith('claim:'))
        with patch.object(organization, 'db', self.db), patch.object(jev, 'db', self.db), \
                patch.object(main, 'db', self.db):
            organization.set_settings(True, organization.settings()['rev'])
            organization.manual_update(self.nid, {'tags': ['synthetic']}, self.scope)
            store.reindex()
            jev.settings({'rev': jev.status()['rev'], 'enabled': False})
            jev.consent('local-wiki', {'rev': 1, 'enabled': False, 'confirm': 'ALLOW_SOURCE_EGRESS'})
            store.save('Peer', 'ordinary save', scope=self.scope)
            with self.db() as c:
                store.save('Another peer', 'transactional save', connection=c, scope=self.scope)
            upload = UploadFile(io.BytesIO(b'imported text'), filename='Imported.md')
            asyncio.run(main.import_notes(upload, {'scope': self.scope}))
            self.assertEqual(lease(), original)
            self.due()
            store.reindex()
            self.assertIsNone(lease()['error'])

    def test_final_dispatch_blocks_expired_lease_during_dns(self):
        self._assert_final_work_denied_zero_paid(lambda _original, _gid: self.due())

    @contextlib.contextmanager
    def _held_worker_response(self):
        entered = threading.Event()
        release = threading.Event()

        def hold_response(request):
            entered.set()
            release.wait(5)
            return self.server.default_handler(request)

        self.server.handler = hold_response
        with self.enable_flag(), patch.object(provider, '_default_socket_factory', self.tls.socket_factory()), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                patch.object(provider, '_default_resolver', self.resolver):
            results = []
            thread = threading.Thread(target=lambda: results.append(worker.tick()))
            thread.start()
            try:
                self.assertTrue(entered.wait(3))
                yield
            finally:
                release.set()
                thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertEqual(results, [True])
        self.assertEqual(len(self.server.requests), 1)
        with self.db() as c:
            events = c.execute("SELECT outcome,bytes FROM embedding_egress_events WHERE bytes>0").fetchall()
            self.assertEqual([event['outcome'] for event in events], ['allow'])

    def test_organization_retry_and_reindex_preserve_inflight_claim_and_status(self):
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main
        self._prepare_staged_external()
        with patch.object(main, 'db', self.db), patch.object(workspace_api, 'db', self.db), \
                patch.object(organization, 'db', self.db), patch.object(organization, 'graph'), \
                patch.object(worker, 'reconcile', organization.reconcile):
            with self._held_worker_response():
                row = {'scope': self.scope}
                status = main.status(row)['jobs'][0]
                self.assertIsNone(status['error'])
                knowledge_service.control(self.nid, 'retry', self.note['rev'], self.scope)
                main.rebuild(row)
                settings = organization.set_settings(True, organization.settings()['rev'])
                self.assertEqual(main.status(row)['jobs'][0], status)
                self.assertFalse(worker.tick())
            self.assertEqual(main.status(row)['jobs'], [])
        with self.db() as c:
            self.assertEqual(c.execute('SELECT policy_rev FROM derived_annotations WHERE note_id=%s',
                                       (self.nid,)).fetchone()['policy_rev'], settings['rev'])

    def _save_owner_settings(self, **changes):
        app = FastAPI()
        embedding_api.register_embedding_api(app, lambda: None, lambda: None)
        update = next(route.endpoint for route in app.routes if route.name == 'update_embedding_settings')
        with patch.object(workspace_api, 'db', self.db):
            return update({
                'backend': EXTERNAL_BACKEND, 'external_enabled': True,
                'provider': 'iamrouter', 'base_url': self.base_url,
                'model': self.model, 'dimension': 384, **changes,
            }, {'scope': self.scope})

    def test_retained_key_save_during_response_commits_once(self):
        _, gid, _ = self._prepare_staged_external()
        # Cross the envelope's whole-second timestamp boundary without sleeping.
        with self.db() as c:
            before = c.execute("""UPDATE embedding_settings SET updated_at=clock_timestamp()-interval '2 seconds'
                                  WHERE workspace_id=%s RETURNING *""", (DEFAULT,)).fetchone()
        with self._held_worker_response():
            self._save_owner_settings()
            with self.db() as c:
                after = c.execute('SELECT * FROM embedding_settings WHERE workspace_id=%s', (DEFAULT,)).fetchone()
            self.assertEqual({key for key in before if before[key] != after[key]}, {'updated_at'})
            self.assertGreater(after['updated_at'].replace(microsecond=0), before['updated_at'].replace(microsecond=0))

        # Force any failed attempt past backoff and exercise the queue again.
        self.due()
        with self.enable_flag(), patch.object(provider, '_default_resolver', self.resolver), \
                patch.object(provider, '_default_socket_factory', self.tls.socket_factory()), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()):
            for _ in range(3):
                self.assertFalse(worker.tick())
        self.assertEqual(len(self.server.requests), 1)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
            self.assertEqual(c.execute("SELECT count(*) AS n FROM embedding_egress_events WHERE outcome='allow'").fetchone()['n'], 1)
            with index_generations.stage_connection(c, gid):
                state = c.execute('SELECT embedded FROM knowledge_state WHERE note_id=%s', (self.nid,)).fetchone()
                self.assertGreater(state['embedded'], 0)

    def test_response_rejected_after_owner_replaces_key_with_same_value(self):
        def replace(c):
            before = c.execute('SELECT * FROM embedding_settings WHERE workspace_id=%s', (DEFAULT,)).fetchone()
            self._save_owner_settings(api_key='synthetic-secret-key')
            after = c.execute('SELECT * FROM embedding_settings WHERE workspace_id=%s', (DEFAULT,)).fetchone()
            self.assertEqual(before['config_version'], after['config_version'])
            self.assertTrue(before['api_key_ciphertext'] != after['api_key_ciphertext'])
            self.assertEqual(after['api_key_version'], before['api_key_version'] + 1)
        self._assert_response_rejected(replace)

    def test_response_rejected_after_ciphertext_only_change(self):
        def replace(c):
            envelope = encrypt_secret(bytearray(b'synthetic-secret-key'), version=1)
            c.execute('UPDATE embedding_settings SET api_key_ciphertext=%s WHERE workspace_id=%s',
                      (envelope.ciphertext, DEFAULT))
        self._assert_response_rejected(replace)

    def test_peer_save_during_response_commits_once_at_live_epoch(self):
        _, gid, model = self._prepare_staged_external()
        with patch.object(organization, 'db', self.db):
            organization.set_settings(True, organization.settings()['rev'])
        self.due()
        with self.db() as c:
            before = worker.version(c)
        with self._held_worker_response():
            peer = store.save('Peer', 'unrelated synthetic content', scope=self.scope)
            with self.db() as c:
                after = worker.version(c)
                self.assertGreater(after, before)
        with self.db() as c:
            jobs = c.execute('SELECT note_id FROM jobs').fetchall()
            self.assertEqual([str(job['note_id']) for job in jobs], [peer])
            with index_generations.stage_connection(c, gid):
                state = c.execute('SELECT revision,model_version,policy_epoch,embedded FROM knowledge_state WHERE note_id=%s',
                                  (self.nid,)).fetchone()
                self.assertEqual((state['revision'], state['model_version'], state['policy_epoch']), (1, model, after))
                self.assertGreater(state['embedded'], 0)
        # The unconsented peer backs off. No second dispatch for the original note.
        self.due()
        with self.enable_flag(), patch.object(provider, '_default_resolver', self.resolver), \
                patch.object(provider, '_default_socket_factory', self.tls.socket_factory()), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()):
            self.assertTrue(worker.tick())
            self.assertFalse(worker.tick())
        self.assertEqual(len(self.server.requests), 1)
        with self.db() as c:
            self.assertEqual(c.execute("SELECT count(*) AS n FROM embedding_egress_events WHERE outcome='allow'").fetchone()['n'], 1)

    def _assert_response_rejected(self, mutation, *, edited=False):
        _, gid, _ = self._prepare_staged_external()
        with self._held_worker_response():
            with self.db() as c:
                mutation(c)
        with self.db() as c:
            job = c.execute('SELECT wanted,attempts,error FROM jobs WHERE note_id=%s', (self.nid,)).fetchone()
            if edited:
                self.assertEqual(job, {'wanted': 2, 'attempts': 0, 'error': None})
            else:
                self.assertEqual(job, {'wanted': 1, 'attempts': 1, 'error': 'projection_failed'})
            with index_generations.stage_connection(c, gid):
                self.assertIsNone(c.execute('SELECT 1 FROM knowledge_state WHERE note_id=%s', (self.nid,)).fetchone())
                self.assertIsNone(c.execute('SELECT 1 FROM retrieval_chunks WHERE note_id=%s', (self.nid,)).fetchone())

    def test_response_rejected_after_note_edit(self):
        self._assert_response_rejected(
            lambda c: store.save('Synthetic', 'changed', self.nid, 1, connection=c, scope=self.scope), edited=True,
        )

    def test_response_rejected_after_consent_revocation(self):
        def revoke(c):
            c.execute('''INSERT INTO embedding_consents(
                           workspace_id,note_id,revision,content_sha256,approval_id,model,policy_version,
                           config_version,consent_version,granted_by,explicit_confirmation,expires_at,revoked_at)
                         SELECT workspace_id,note_id,revision,content_sha256,approval_id,model,policy_version,
                           config_version,consent_version+1,granted_by,'REVOKE_SOURCE_EGRESS',now(),now()
                         FROM embedding_consents WHERE note_id=%s''', (self.nid,))
        self._assert_response_rejected(revoke)

    def test_response_rejected_after_unversioned_content_change(self):
        self._assert_response_rejected(lambda c: c.execute("UPDATE notes SET body='changed' WHERE id=%s", (self.nid,)))

    def test_response_rejected_after_consent_expiry(self):
        self._assert_response_rejected(lambda c: c.execute('UPDATE embedding_consents SET expires_at=now()'))

    def test_response_rejected_after_grantor_downgrade(self):
        self._assert_response_rejected(lambda c: c.execute("UPDATE workspace_members SET role='editor'"))
        self.due()
        bridge = self.tls.socket_factory()
        with self.enable_flag(), patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(provider, '_default_resolver', self.resolver):
            self.assertTrue(worker.tick())
        self.assertEqual(bridge.sockets, [])
        self.assertEqual(len(self.server.requests), 1)

    def test_response_rejected_after_approval_revocation(self):
        self._assert_response_rejected(lambda c: c.execute('UPDATE embedding_approvals SET revoked_at=clock_timestamp()'))

    def test_response_rejected_after_source_restriction_change(self):
        self._assert_response_rejected(lambda c: c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.nid,)))

    def test_response_rejected_after_claim_expiry(self):
        self._assert_response_rejected(lambda c: c.execute("UPDATE jobs SET next_try=clock_timestamp()-interval '1 second'"))

    def test_response_rejected_after_config_change(self):
        self._assert_response_rejected(lambda c: c.execute('UPDATE embedding_settings SET config_version=config_version+1'))

    def test_response_rejected_after_generation_change(self):
        self._assert_response_rejected(lambda c: c.execute("UPDATE index_generations SET model_version='changed' WHERE status='building'"))

    def test_final_dispatch_blocks_note_edit_during_dns(self):
        def mutate(_original, _gid):
            note = self.note_row()
            store.save(note['title'], note['body'] + '\r\nEdited during DNS', self.nid, note['rev'], scope=self.scope)
        self._assert_final_work_denied_zero_paid(mutate)

    def test_final_dispatch_blocks_note_deletion_during_dns(self):
        def mutate(_original, _gid):
            note = self.note_row()
            store.save(note['title'], note['body'], self.nid, note['rev'], deleted=True, scope=self.scope)
        self._assert_final_work_denied_zero_paid(mutate)

    def test_final_dispatch_blocks_job_cancellation_during_dns(self):
        def mutate(_original, _gid):
            note = self.note_row()
            knowledge_service.control(self.nid, 'cancel', note['rev'], self.scope)
        self._assert_final_work_denied_zero_paid(mutate, expected_cancelled=True)

    def test_final_dispatch_blocks_stage_discard_during_dns(self):
        def mutate(original, gid):
            generation_service.control({
                'action': 'discard', 'expected_active': original, 'generation_id': gid,
            }, self.scope)
        self._assert_final_work_denied_zero_paid(mutate)
        with self.db() as c:
            self.assertFalse(c.execute('SELECT 1 FROM index_generations WHERE workspace_id=%s AND status=%s',
                                       (DEFAULT, 'building')).fetchone())

    def test_deleted_note_cleans_active_and_staged_without_inference(self):
        # Active generation deletion cleanup without any inference or paid dispatch.
        self.clear_config()
        self.drain()
        self._configure()
        note = self.note_row()
        store.save(note['title'], note['body'], self.nid, note['rev'], deleted=True, scope=self.scope)
        self.due()
        bridge = self.tls.socket_factory()
        with self.enable_flag(), \
                patch.object(provider, 'embed_workspace_texts', side_effect=AssertionError('inference called on deletion')), \
                patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
            self.assertTrue(worker.tick())
        with self.db() as c:
            self.assertFalse(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
            self.assertEqual(c.execute('SELECT count(*) AS n FROM chunks WHERE note_id=%s', (self.nid,)).fetchone()['n'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM retrieval_chunks WHERE note_id=%s', (self.nid,)).fetchone()['n'], 0)
            self.assertTrue(c.execute('SELECT deleted FROM notes WHERE id=%s', (self.nid,)).fetchone()['deleted'])
        self.assertEqual(self.server.requests, [])
        self.assertEqual(bridge.sockets, [])

    def test_deleted_note_cleans_staged_generation_without_inference_and_publishes(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        gid = generation_service.control({
            'action': 'build', 'expected_active': original,
            'batch_size': 32, 'model_version': fingerprint,
        }, self.scope)['generation_id']
        note = self.note_row()
        store.save(note['title'], note['body'], self.nid, note['rev'], deleted=True, scope=self.scope)
        self.due()
        bridge = self.tls.socket_factory()
        with self.enable_flag(), \
                patch.object(provider, 'embed_workspace_texts', side_effect=AssertionError('inference called on deletion')), \
                patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
            self.assertTrue(worker.tick())
        with self.db() as c:
            self.assertFalse(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
            for table in ('chunks', 'retrieval_chunks', 'knowledge_state'):
                self.assertEqual(
                    c.execute(
                        'SELECT count(*) AS n FROM ' + index_generations.schema(gid) + '.' + table + ' WHERE note_id=%s',
                        (self.nid,),
                    ).fetchone()['n'], 0,
                )
            manifest = c.execute(
                'SELECT deleted FROM index_generation_sources WHERE generation_id=%s AND note_id=%s',
                (gid, self.nid),
            ).fetchone()
            self.assertTrue(manifest['deleted'])
        self.assertEqual(self.server.requests, [])
        self.assertEqual(bridge.sockets, [])
        generation_service.control({
            'action': 'publish', 'expected_active': original, 'generation_id': gid,
        }, self.scope)
        self.assertEqual(self.head(), gid)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM chunks WHERE note_id=%s', (self.nid,)).fetchone()['n'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM retrieval_chunks WHERE note_id=%s', (self.nid,)).fetchone()['n'], 0)

    def test_local_selection_never_grabs_external_job(self):
        self.clear_config()
        self.drain()
        self._configure()
        note = self.note_row()
        store.save(note['title'], note['body'] + '\r\nExternal queued edit', self.nid, note['rev'], scope=self.scope)
        self.due()
        with self.db() as c:
            before = dict(c.execute('SELECT * FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
        with patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
            self.assertFalse(worker._local_tick())
        with self.db() as c:
            after = dict(c.execute('SELECT * FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
        self.assertEqual(after, before)

    def test_overlapping_workers_claim_and_dispatch_external_job_once(self):
        self.clear_config()
        self.drain()
        original = self.head()
        self._configure()
        with self.db() as c:
            fingerprint = provider.load_workspace_state(c, DEFAULT).model_version
        generation_service.control({
            'action': 'build', 'expected_active': original,
            'batch_size': 32, 'model_version': fingerprint,
        }, self.scope)
        self.due()
        self.server.reset()
        self.server.handler = lambda request: (
            time.sleep(0.2),
            self.server.default_handler(request),
        )[1]
        bridge = self.tls.socket_factory()
        barrier = threading.Barrier(2)
        results = []
        errors = []
        lock = threading.Lock()

        def run():
            try:
                barrier.wait(5)
                value = worker.tick()
                with lock:
                    results.append(value)
            except BaseException as error:
                with lock:
                    errors.append(error)

        with self.enable_flag(), \
                patch.object(provider, '_default_socket_factory', bridge), \
                patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                patch.object(provider, '_default_resolver', self.resolver), \
                patch.object(worker, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                patch.object(worker, 'embed_many', side_effect=AssertionError('local embedding used')):
            threads = [threading.Thread(target=run) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(10)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(errors, [])
        self.assertTrue(any(results))
        self.assertEqual(len(self.server.requests), 1)
        with self.db() as c:
            self.assertFalse(c.execute('SELECT 1 FROM jobs WHERE note_id=%s', (self.nid,)).fetchone())
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM embedding_egress_events WHERE outcome='allow'").fetchone()['n'], 1,
            )
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM embedding_egress_events WHERE bytes>0").fetchone()['n'], 1,
            )

    def test_slow_preflight_connection_is_bounded_before_dns(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_connection():
            entered.set()
            release.wait(5)
            return self.db()

        bridge = self.tls.socket_factory()
        with self.enable_flag(), patch.object(provider, 'TOTAL_TIMEOUT', 0.15):
            try:
                start = time.monotonic()
                with self.assertRaises(SecurityError) as caught:
                    self.call(connection_factory=slow_connection, socket_factory=bridge)
                self.assertEqual(caught.exception.code, 'transport')
                self.assertLess(time.monotonic() - start, 1.0)
                self.assertTrue(entered.is_set())
                with provider._ADMISSION_LOCK:
                    self.assertEqual(len(provider._ACTIVE_DISPATCHES), 1)
            finally:
                release.set()
                self._wait_dispatch_idle()
        self.assertEqual(self.resolver_calls, [])
        self._assert_zero_paid_dispatch(bridge)

    def test_interrupt_during_start_keeps_other_admission_and_blocks_late_work(self):
        original_start = threading.Thread.start
        launched = []
        bridge = self.tls.socket_factory()

        def interrupt_start(thread):
            original_start(thread)
            launched.append(thread)
            raise KeyboardInterrupt()

        other = threading.current_thread()
        with provider._ADMISSION_LOCK:
            provider._ACTIVE_DISPATCHES.add(other)
        try:
            with self.enable_flag(), patch.object(threading.Thread, 'start', interrupt_start):
                with self.assertRaises(KeyboardInterrupt):
                    self.call(socket_factory=bridge)
            launched[0].join(2)
            self.assertFalse(launched[0].is_alive())
            with provider._ADMISSION_LOCK:
                self.assertEqual(provider._ACTIVE_DISPATCHES, {other})
        finally:
            with provider._ADMISSION_LOCK:
                provider._ACTIVE_DISPATCHES.discard(other)
        self.assertEqual(self.resolver_calls, [])
        self._assert_zero_paid_dispatch(bridge)

    def test_timeout_cannot_reregister_worker_after_it_released_admission(self):
        release = threading.Event()
        original_run = threading.Thread.run
        workers = []

        def delay_exit(thread):
            workers.append(thread)
            original_run(thread)
            release.wait(5)

        def timeout_after_release(done, deadline):
            self.assertTrue(done.wait(3))
            self.assertTrue(workers[0].is_alive())
            return False

        try:
            with self.enable_flag(), patch.object(threading.Thread, 'run', delay_exit), \
                    patch.object(provider, '_wait_for_dispatch', timeout_after_release):
                with self.assertRaises(SecurityError):
                    self.call(resolver=lambda host, port: [])
        finally:
            release.set()
            for thread in workers:
                thread.join(2)
        self._wait_dispatch_idle()

    def test_cancel_during_lazy_allocation_never_connects_or_starts_tls(self):
        entered = threading.Event()
        release = threading.Event()
        bridge = self.tls.socket_factory()

        def paused_factory(version):
            entered.set()
            release.wait(5)
            return bridge(version)

        def cancel(done, deadline):
            self.assertTrue(entered.wait(3))
            raise asyncio.CancelledError()

        with self.enable_flag(), patch.object(provider, '_default_socket_factory', paused_factory), \
                patch.object(provider, '_wait_for_dispatch', cancel):
            try:
                with self.assertRaises(asyncio.CancelledError):
                    self.call(socket_factory=None)
            finally:
                release.set()
                self._wait_dispatch_idle()
        self.assertEqual(len(bridge.sockets), 1)
        self.assertIsNone(bridge.sockets[0].requested)
        self.assertEqual(bridge.sockets[0].fileno(), -1)
        self.assertEqual(self.server.connections, 0)
        self.assertEqual(self.server.sni, [])
        self.assertEqual(self.server.requests, [])

    def test_cancel_during_tls_handoff_prevents_handshake(self):
        entered = threading.Event()
        release = threading.Event()
        context = self.tls.client_factory()()
        wrap = context.wrap_socket

        def paused_wrap(*args, **kwargs):
            tls = wrap(*args, **kwargs)
            entered.set()
            release.wait(5)
            return tls

        def cancel(done, deadline):
            self.assertTrue(entered.wait(3))
            raise asyncio.CancelledError()

        with self.enable_flag(), patch.object(context, 'wrap_socket', paused_wrap), \
                patch.object(provider, '_wait_for_dispatch', cancel):
            try:
                with self.assertRaises(asyncio.CancelledError):
                    self.call(tls_context_factory=lambda: context)
            finally:
                release.set()
                self._wait_dispatch_idle()
        self.assertEqual(self.server.sni, [])
        self.assertEqual(self.server.requests, [])

    def test_cancellation_during_timeout_cleanup_propagates(self):
        entered = threading.Event()
        release = threading.Event()

        def hold_response(request):
            entered.set()
            release.wait(5)
            return self.server.default_handler(request)

        def timeout(done, deadline):
            self.assertTrue(entered.wait(3))
            done.wait = unittest.mock.Mock(side_effect=asyncio.CancelledError)
            return False

        self.server.handler = hold_response
        try:
            with self.enable_flag(), patch.object(provider, '_wait_for_dispatch', timeout):
                with self.assertRaises(asyncio.CancelledError):
                    self.call()
                self._wait_dispatch_idle()
        finally:
            release.set()
        self.assertEqual(len(self.server.requests), 1)

    def test_slow_dns_exhausts_total_deadline_holds_slot_until_worker_exits(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_resolver(host, port):
            entered.set()
            release.wait(5)
            return ['93.184.216.34']

        bridge = self.tls.socket_factory()
        self.server.reset()
        tracked = []
        original_decrypt = provider.decrypt_secret

        def tracking(envelope):
            buffer = original_decrypt(envelope)
            tracked.append(buffer)
            return buffer

        old_max = provider.MAX_CONCURRENT_DISPATCHES
        try:
            with patch.object(provider, 'TOTAL_TIMEOUT', 0.15), \
                    patch.object(provider, 'CLEANUP_GRACE_SECONDS', 0.05), \
                    patch.object(provider, 'MAX_CONCURRENT_DISPATCHES', 1), \
                    patch.object(provider, 'decrypt_secret', side_effect=tracking), \
                    self.enable_flag():
                started = time.monotonic()
                with self.assertRaises(SecurityError) as caught:
                    self.call(resolver=slow_resolver, socket_factory=bridge,
                              tls_context_factory=self.tls.client_factory())
                self.assertEqual(caught.exception.code, 'transport')
                self.assertLess(time.monotonic() - started, 1.0)
                self.assertTrue(entered.is_set())
                with provider._ADMISSION_LOCK:
                    self.assertEqual(len(provider._ACTIVE_DISPATCHES), 1)
                # The worker still holds its mutable key buffer until it exits.
                self.assertTrue(tracked)
                self.assertNotEqual(tracked[0], bytearray(len(tracked[0])))
                # Slot remains occupied while the blocked worker is still alive.
                with self.assertRaises(SecurityError) as busy:
                    self.call(resolver=self.resolver, socket_factory=self.tls.socket_factory(),
                              tls_context_factory=self.tls.client_factory())
                self.assertEqual(busy.exception.code, 'transport')
                release.set()
                self._wait_dispatch_idle()
                with provider._ADMISSION_LOCK:
                    self.assertEqual(len(provider._ACTIVE_DISPATCHES), 0)
                for buffer in tracked:
                    self.assertEqual(buffer, bytearray(len(buffer)))
                # The released slow-DNS worker never reserved quota or sent anything.
                with self.db() as c:
                    self.assertEqual(
                        c.execute("SELECT count(*) AS n FROM embedding_egress_events WHERE bytes>0").fetchone()['n'], 0,
                    )
                self.assertEqual(self.server.requests, [])
        finally:
            release.set()
            self._wait_dispatch_idle()
            with provider._ADMISSION_LOCK:
                self.assertEqual(old_max, provider.MAX_CONCURRENT_DISPATCHES)

    def test_cancellation_propagates_closes_socket_and_defers_slot_and_buffer_cleanup(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_resolver(host, port):
            entered.set()
            release.wait(5)
            return ['93.184.216.34']

        def cancel_wait(done, deadline):
            self.assertTrue(entered.wait(2))
            raise KeyboardInterrupt()

        bridge = self.tls.socket_factory()
        with patch.object(provider, 'CLEANUP_GRACE_SECONDS', 0.05), \
                patch.object(provider, '_wait_for_dispatch', side_effect=cancel_wait), \
                self.enable_flag():
            try:
                with self.assertRaises(KeyboardInterrupt):
                    self.call(resolver=slow_resolver, socket_factory=bridge,
                              tls_context_factory=self.tls.client_factory())
                with provider._ADMISSION_LOCK:
                    self.assertEqual(len(provider._ACTIVE_DISPATCHES), 1)
            finally:
                release.set()
        self._wait_dispatch_idle()
        self.assertEqual(self.server.requests, [])

        # Cancellation while an active socket is waiting for a slow response closes it
        # promptly, scrubs worker-owned buffers only at worker exit, and releases the slot.
        self.server.reset()
        self.server.handler = lambda request: (
            time.sleep(0.8),
            self.server.default_handler(request),
        )[1]
        tracked = []
        original_decrypt = provider.decrypt_secret

        def tracking(envelope):
            buffer = original_decrypt(envelope)
            tracked.append(buffer)
            return buffer

        def cancel_after_request(done, deadline):
            deadline_wait = time.monotonic() + 2
            while time.monotonic() < deadline_wait and not self.server.requests:
                time.sleep(0.01)
            self.assertTrue(self.server.requests)
            raise KeyboardInterrupt()

        started = time.monotonic()
        with patch.object(provider, 'CLEANUP_GRACE_SECONDS', 0.05), \
                patch.object(provider, '_wait_for_dispatch', side_effect=cancel_after_request), \
                patch.object(provider, 'decrypt_secret', side_effect=tracking), \
                self.enable_flag():
            try:
                with self.assertRaises(KeyboardInterrupt):
                    self.call(resolver=self.resolver, socket_factory=bridge,
                              tls_context_factory=self.tls.client_factory())
            finally:
                self.server.handler = self.server.default_handler
        self.assertLess(time.monotonic() - started, 0.7)
        self._wait_dispatch_idle()
        self.assertTrue(tracked)
        for buffer in tracked:
            self.assertEqual(buffer, bytearray(len(buffer)))

    def test_http_get_search_and_mcp_never_use_external_query_egress(self):
        self.publish_external_generation()
        main = self.search_main()
        client = self.search_client(main)
        baseline_paid = self.paid_event_count()
        from app import mcp_surface as surface
        secret = 'synthetic-' + uuid.uuid4().hex
        token_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,expires,issuer_id,workspace_id) "
                "VALUES(%s,'fixture',%s,%s,ARRAY['read','search'],now()+interval '1 hour',%s,%s)",
                (token_id, hashlib.sha256(secret.encode()).hexdigest(), [self.nid], OWNER, DEFAULT),
            )
        ctx = SimpleNamespace(request_context=SimpleNamespace(request=SimpleNamespace(
            headers={'authorization': 'Bearer ' + secret})))
        with self.query_transport() as bridge, \
                patch.object(surface, 'db', self.db), \
                patch.object(read_service, 'embed', side_effect=AssertionError('external query embed attempted')), \
                patch.object(read_service, 'embedding_version', side_effect=AssertionError('local query fingerprint attempted')):
            semantic = client.get('/api/search', params={'q': 'First', 'mode': 'semantic'})
            self.assertEqual(semantic.status_code, 503)
            hybrid = client.get('/api/search', params={'q': 'First', 'mode': 'hybrid'})
            self.assertEqual(hybrid.status_code, 200)
            self.assertIsInstance(hybrid.json(), list)
            with self.assertRaises(HTTPException) as unavailable:
                surface.search('First', ctx, mode='semantic')
            self.assertEqual(unavailable.exception.status_code, 503)
            mcp_hybrid = surface.search('First', ctx, mode='hybrid')
            self.assertEqual(mcp_hybrid.structuredContent['trust'], 'untrusted_note_data')
            self.assertIsInstance(mcp_hybrid.structuredContent['data'], list)
        self.assert_zero_query_egress(bridge, baseline_paid)

    def test_http_post_search_disabled_flag_zero_egress(self):
        self.publish_external_generation()
        main = self.search_main()
        client = self.search_client(main)
        for value in (None, '', '0', 'true', 'yes', ' 1', '1 '):
            with self.subTest(flag=value):
                self.server.reset()
                self.resolver_calls.clear()
                baseline_paid = self.paid_event_count()
                bridge = self.tls.socket_factory()
                with patch.dict(os.environ, {}, clear=False), \
                        patch.object(provider, '_default_socket_factory', bridge), \
                        patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                        patch.object(provider, '_default_resolver', self.resolver):
                    if value is None:
                        os.environ.pop('LIVE_EMBEDDING_HTTP_ENABLED', None)
                    else:
                        os.environ['LIVE_EMBEDDING_HTTP_ENABLED'] = value
                    response = client.post('/api/search', json=self.search_body())
                self.assertEqual(response.status_code, 403, response.text)
                self.assertEqual(response.json(), {'detail': 'External query unavailable'})
                self.assert_zero_query_egress(bridge, baseline_paid)

    def test_http_post_search_malformed_or_unconfirmed_zero_egress(self):
        self.publish_external_generation()
        main = self.search_main()
        client = self.search_client(main)
        valid = self.search_body()
        missing_confirmation = {
            key: value for key, value in valid.items() if key != 'external_query_confirmed'
        }
        cases = [
            ({**valid, 'external_query_confirmed': False}, 403),
            ({**valid, 'external_query_confirmed': 'true'}, 400),
            ({**valid, 'external_query_confirmed': 1}, 400),
            ({**valid, 'external_query_confirmed': None}, 400),
            ({**valid, 'extra': 'field'}, 400),
            ({key: value for key, value in valid.items() if key != 'q'}, 400),
            ({**valid, 'q': ''}, 400),
            ({**valid, 'q': 'x' * 501}, 400),
            ({**valid, 'mode': 'unknown'}, 400),
            ({**valid, 'expected_active': 'not-a-uuid'}, 400),
            ({**valid, 'approval_id': 'not-a-uuid'}, 400),
            ({**valid, 'model': 'bad model'}, 400),
        ]
        for body, expected_status in cases:
            with self.subTest(body=body), self.query_transport() as bridge:
                self.server.reset()
                self.resolver_calls.clear()
                baseline_paid = self.paid_event_count()
                response = client.post('/api/search', json=body)
                self.assertEqual(response.status_code, expected_status, response.text)
                self.assertNotIn('First', response.text)
                self.assert_zero_query_egress(bridge, baseline_paid)
        with self.query_transport() as bridge:
            self.server.reset()
            self.resolver_calls.clear()
            baseline_paid = self.paid_event_count()
            missing = client.post('/api/search', json=missing_confirmation)
            self.assertEqual(missing.status_code, 400, missing.text)
            self.assertNotIn('First', missing.text)
            self.assert_zero_query_egress(bridge, baseline_paid)
        for content in (b'{"q":', b'[]', b'', b'{"q":"First","q":"Second",'
                        b'"mode":"semantic","expected_active":"' + valid['expected_active'].encode() +
                        b'","approval_id":"' + valid['approval_id'].encode() +
                        b'","model":"' + valid['model'].encode() +
                        b'","external_query_confirmed":true}'):
            with self.subTest(content=content), self.query_transport() as bridge:
                self.server.reset()
                self.resolver_calls.clear()
                baseline_paid = self.paid_event_count()
                response = client.post(
                    '/api/search', content=content,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(response.status_code, 400, response.text)
                self.assert_zero_query_egress(bridge, baseline_paid)

    def test_http_post_search_binding_scope_auth_and_csrf_zero_egress(self):
        self.publish_external_generation()
        main = self.search_main()
        client = self.search_client(main)
        for changes in (
            {'expected_active': str(uuid.uuid4())},
            {'approval_id': str(uuid.uuid4())},
            {'model': 'other-synthetic-model'},
        ):
            with self.subTest(changes=changes), self.query_transport() as bridge:
                self.server.reset()
                self.resolver_calls.clear()
                baseline_paid = self.paid_event_count()
                response = client.post('/api/search', json=self.search_body(**changes))
                self.assertEqual(response.status_code, 409, response.text)
                self.assertNotIn('First', response.text)
                self.assert_zero_query_egress(bridge, baseline_paid)
        denied_clients = [
            ('unauthenticated', self.search_client(main, token=False), 401),
            ('bad-csrf', self.search_client(main, csrf='wrong-csrf'), 403),
            ('missing-csrf', self.search_client(main, csrf=None), 403),
            ('bad-origin', self.search_client(main, origin='https://evil.invalid'), 403),
            ('missing-origin', self.search_client(main, origin=False), 403),
        ]
        for label, denied_client, expected_status in denied_clients:
            with self.subTest(case=label), self.query_transport() as bridge:
                self.server.reset()
                self.resolver_calls.clear()
                baseline_paid = self.paid_event_count()
                response = denied_client.post('/api/search', json=self.search_body())
                self.assertEqual(response.status_code, expected_status, response.text)
                self.assert_zero_query_egress(bridge, baseline_paid)
        other_wid = str(uuid.uuid4())
        other_nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s)', (other_wid, 'Other workspace'))
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,'Other','other body',1)",
                (other_nid, other_wid),
            )
            c.execute(
                'INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,%s,%s)',
                (other_nid, OWNER, 'viewer', OWNER),
            )
        with self.query_transport() as bridge:
            self.server.reset()
            self.resolver_calls.clear()
            baseline_paid = self.paid_event_count()
            cross = client.post('/api/search', json=self.search_body())
            self.assertEqual(cross.status_code, 403, cross.text)
            self.assertEqual(cross.json(), {'detail': 'External search scope unavailable'})
            self.assert_zero_query_egress(bridge, baseline_paid)
        outsider_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (outsider_id, 'synthetic-outsider'))
        outsider = self.search_client(main, user_id=outsider_id)
        with self.query_transport() as bridge:
            self.server.reset()
            self.resolver_calls.clear()
            baseline_paid = self.paid_event_count()
            nonmember = outsider.post('/api/search', json=self.search_body())
            self.assertEqual(nonmember.status_code, 403, nonmember.text)
            self.assert_zero_query_egress(bridge, baseline_paid)

    def test_http_post_search_consented_egress_audit_results_and_privacy(self):
        self.publish_external_generation()
        with self.db() as c:
            c.execute('DELETE FROM embedding_consents')
            c.execute('DELETE FROM embedding_egress_events')
        main = self.search_main()
        client = self.search_client(main)
        self.server.reset()
        self.resolver_calls.clear()
        expected_query = 'Caf\u00e9 synthetic-query-sentinel'
        raw_query = '  Cafe\u0301 synthetic-query-sentinel  '
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        root = logging.getLogger()
        root.addHandler(handler)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            with self.query_transport() as bridge:
                response = client.post('/api/search', json=self.search_body(q=raw_query, mode='semantic'))
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.headers.get('X-Semantic-Available'), 'true')
                data = response.json()
                self.assertIsInstance(data, list)
                self.assertEqual({hit['id'] for hit in data}, {self.nid})
                self.assertEqual(len(self.server.requests), 1)
                self.assertEqual(len(bridge.sockets), 1)
                self.assertEqual(bridge.sockets[0].requested, ('93.184.216.34', 443))
                self.assertEqual(self.server.sni, ['router.invalid'])
                request_line, headers, _body, payload = _split_request(self.server.requests[0])
                self.assertEqual(request_line, 'POST /v1/embeddings HTTP/1.1')
                self.assertEqual(headers['authorization'], 'Bearer synthetic-secret-key')
                self.assertEqual(payload, {'model': self.model, 'input': [expected_query]})
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)
        self.assertNotIn(expected_query, json.dumps(data))
        self.assertNotIn(expected_query, stream.getvalue())
        self.assertNotIn(raw_query, stream.getvalue())
        self.assertNotIn('synthetic-secret-key', stream.getvalue())
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM embedding_consents').fetchone()['n'], 0)
            events = c.execute('SELECT * FROM embedding_egress_events').fetchall()
            self.assertEqual(len(events), 1)
            event = events[0]
            self.assertEqual(event['outcome'], 'allow')
            self.assertEqual(event['reason'], 'ok')
            self.assertGreater(event['bytes'], 0)
            query_sources = [str(x) for x in event['source_ids']]
            self.assertEqual(len(query_sources), 1)
            self.assertNotEqual(query_sources[0], self.nid)
            self.assertIsNone(c.execute('SELECT 1 FROM notes WHERE id=%s', (query_sources[0],)).fetchone())
            event_json = json.dumps(dict(event), default=str)
            for leaked in (expected_query, raw_query, 'synthetic-query-sentinel',
                           'synthetic-secret-key', 'router.invalid'):
                self.assertNotIn(leaked, event_json)
        self.server.reset()
        self.resolver_calls.clear()
        with self.query_transport() as bridge:
            second = client.post('/api/search', json=self.search_body(q=expected_query, mode='hybrid'))
            self.assertEqual(second.status_code, 200, second.text)
            self.assertEqual(len(self.server.requests), 1)
            self.assertEqual(len(bridge.sockets), 1)
        with self.db() as c:
            events = c.execute('SELECT * FROM embedding_egress_events ORDER BY at').fetchall()
            self.assertEqual(len(events), 2)
            query_sources = [[str(x) for x in event['source_ids']][0] for event in events]
            self.assertEqual(len(set(query_sources)), 2)
            self.assertTrue(all(source != self.nid for source in query_sources))
            self.assertEqual(c.execute('SELECT count(*) AS n FROM embedding_consents').fetchone()['n'], 0)

    def test_http_post_search_provider_failure_sanitized_no_local_fallback(self):
        self.publish_external_generation()
        with self.db() as c:
            c.execute('DELETE FROM embedding_consents')
            c.execute('DELETE FROM embedding_egress_events')
        main = self.search_main()
        client = self.search_client(main)
        query = 'failure-query-sentinel'
        failures = (
            lambda request: _http_response(200, _embedding_json(self.model, 1, dimension=383)),
            lambda request: _http_response(500, b'failure-body-sentinel'),
        )
        for failure in failures:
            with self.subTest(failure=failure), self.query_transport() as bridge, \
                    patch.object(read_service, 'embed', side_effect=AssertionError('local query embed used')), \
                    patch.object(read_service, 'embedding_version', side_effect=AssertionError('local fingerprint used')), \
                    patch.object(store, 'embed_many', side_effect=AssertionError('local embedding used')):
                self.server.reset()
                self.resolver_calls.clear()
                self.server.handler = failure
                response = client.post('/api/search', json=self.search_body(q=query))
                self.assertEqual(response.status_code, 502, response.text)
                self.assertEqual(response.json(), {'detail': 'External query failed'})
                self.assertEqual(len(self.server.requests), 1)
                self.assertEqual(len(bridge.sockets), 1)
                for leaked in (query, 'synthetic-secret-key', self.base_url, 'failure-body-sentinel'):
                    self.assertNotIn(leaked, response.text)
        with self.db() as c:
            events = c.execute('SELECT outcome,reason FROM embedding_egress_events ORDER BY at').fetchall()
            self.assertEqual([event['outcome'] for event in events], ['error', 'error'])
            self.assertEqual({event['reason'] for event in events}, {'dimension', 'transport'})

    def test_http_post_search_keyword_semantic_available_matches_get(self):
        self.publish_external_generation()
        main = self.search_main()
        client = self.search_client(main)
        with self.query_transport() as bridge:
            self.server.reset()
            self.resolver_calls.clear()
            baseline_paid = self.paid_event_count()
            get_response = client.get('/api/search', params={'q': 'First', 'mode': 'keyword'})
            post_response = client.post(
                '/api/search', json=self.search_body(q='First', mode='keyword'),
            )
            self.assertEqual(get_response.status_code, 200, get_response.text)
            self.assertEqual(post_response.status_code, 200, post_response.text)
            self.assertEqual(get_response.headers.get('X-Semantic-Available'), 'false')
            self.assertEqual(
                post_response.headers.get('X-Semantic-Available'),
                get_response.headers.get('X-Semantic-Available'),
            )
            self.assertEqual(
                [hit['id'] for hit in post_response.json()],
                [hit['id'] for hit in get_response.json()],
            )
            self.assert_zero_query_egress(bridge, baseline_paid)

    def test_http_post_search_asgi_cancel_during_dns_aborts_dispatch(self):
        self.publish_external_generation()
        with self.db() as c:
            c.execute('DELETE FROM embedding_consents')
            c.execute('DELETE FROM embedding_egress_events')
        main = self.search_main()
        session_token = secrets.token_hex(16)
        csrf = 'synthetic-csrf'
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 hour',%s)",
                (main.digest(session_token), csrf, OWNER),
            )
        entered = threading.Event()
        release = threading.Event()

        def paused_resolver(host, port):
            entered.set()
            if not release.wait(5):
                raise AssertionError('paused resolver timeout')
            return ['93.184.216.34']

        tracked = []
        original_decrypt = provider.decrypt_secret

        def tracking(envelope):
            buffer = original_decrypt(envelope)
            tracked.append(buffer)
            return buffer

        bridge = self.tls.socket_factory()

        async def cancel_during_resolution():
            transport = httpx.ASGITransport(app=main.app)
            headers = {
                'Origin': main.ORIGIN,
                'X-CSRF': csrf,
                'X-Workspace-Id': DEFAULT,
                'Cookie': '__Host-wiki=' + session_token,
            }
            async with httpx.AsyncClient(
                transport=transport, base_url=main.ORIGIN, headers=headers,
            ) as client:
                task = asyncio.create_task(
                    client.post('/api/search', json=self.search_body(q='cancel-query-sentinel')),
                )
                self.assertTrue(await asyncio.to_thread(entered.wait, 5), 'dispatch never reached DNS')
                self.assertTrue(tracked)
                self.assertNotEqual(tracked[0], bytearray(len(tracked[0])))
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

        try:
            with self.enable_flag(), \
                    patch.object(provider, '_default_socket_factory', bridge), \
                    patch.object(provider, '_default_tls_context_factory', self.tls.client_factory()), \
                    patch.object(provider, '_default_resolver', paused_resolver), \
                    patch.object(provider, 'decrypt_secret', side_effect=tracking):
                asyncio.run(cancel_during_resolution())
                release.set()
                self._wait_dispatch_idle()
                with provider._ADMISSION_LOCK:
                    self.assertEqual(provider._ACTIVE_DISPATCHES, set())
        finally:
            release.set()
        self.assertTrue(tracked)
        for buffer in tracked:
            self.assertEqual(buffer, bytearray(len(buffer)))
        self.assertEqual(self.server.requests, [])
        self.assertEqual(bridge.sockets, [])
        self.assertEqual(self.resolver_calls, [])
        self.assertEqual(self.paid_event_count(), 0)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM embedding_egress_events').fetchone()['n'], 0,
            )


if __name__ == '__main__':
    unittest.main()
