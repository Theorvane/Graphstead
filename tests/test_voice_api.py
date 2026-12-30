"""Isolated PostgreSQL and pinned-IP TLS tests for voice dictation backend.

Runs only against a disposable private Unix-socket PostgreSQL fixture and a
local loopback TLS mock with synthetic DNS. Zero Docker, zero live provider
calls, zero external network, and no audio/transcript persistence.
"""
from __future__ import annotations

import asyncio
import contextlib
import datetime
import io
import json
import logging
import os
import pathlib
import secrets
import socket
import ssl
import tempfile
import threading
import time
import unittest
import uuid
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.errors import CheckViolation

from app import voice_api, workspace_api
from app.llm.local_custody import (
    MASTER_KEY_ENV,
    PREVIOUS_MASTER_KEY_ENV,
    EncryptedSecret,
    decrypt_secret,
    scrub_bytearray,
)
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK

try:
    import test_knowledge_sql as fixture
except ModuleNotFoundError:
    from tests import test_knowledge_sql as fixture


_MAIN = None


def _load_main():
    global _MAIN
    if _MAIN is None:
        with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
            from app import main as main_mod
        _MAIN = main_mod
    return _MAIN


def _make_certificates(directory):
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Synthetic Voice CA')])
    now = datetime.datetime.now(datetime.timezone.utc)
    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )
    server_key = ec.generate_private_key(ec.SECP256R1())
    server_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'speech.invalid')])
    server_cert = (
        x509.CertificateBuilder()
        .subject_name(server_name)
        .issuer_name(ca_name)
        .public_key(server_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName([x509.DNSName('speech.invalid')]),
            critical=False,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .sign(ca_key, hashes.SHA256())
    )
    ca_path = directory / 'ca.pem'
    cert_path = directory / 'server.pem'
    key_path = directory / 'server.key'
    ca_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
    cert_path.write_bytes(server_cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        server_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return ca_path, cert_path, key_path


def _raw_response(
    body: bytes = b'',
    *,
    status: str = '200 OK',
    content_type: str | None = 'application/json',
    extra_headers=(),
    chunked: bool = False,
    split_chunks: int = 3,
):
    headers = []
    if content_type is not None:
        headers.append(('Content-Type', content_type))
    if chunked:
        headers.append(('Transfer-Encoding', 'chunked'))
    else:
        headers.append(('Content-Length', str(len(body))))
    headers.extend(extra_headers)
    head = f'HTTP/1.1 {status}\r\n' + ''.join(
        f'{name}: {value}\r\n' for name, value in headers
    ) + '\r\n'
    if not chunked:
        return [head.encode('ascii') + body]
    pieces = [head.encode('ascii')]
    if body:
        size = max(1, len(body) // split_chunks)
        parts = [body[index:index + size] for index in range(0, len(body), size)]
        framed = b''.join(
            f'{len(part):x}\r\n'.encode('ascii') + part + b'\r\n'
            for part in parts
        ) + b'0\r\n\r\n'
        if len(framed) > 12:
            half = len(framed) // 2
            pieces.extend([framed[:half], framed[half:]])
        else:
            pieces.append(framed)
    else:
        pieces.append(b'0\r\n\r\n')
    return pieces


class _TLSMockServer:
    def __init__(self, ca_path, cert_path, key_path, responder):
        self.ca_path = ca_path
        self._cert_path = cert_path
        self._key_path = key_path
        self._responder = responder
        self.received = threading.Event()
        self.request = None
        self.sni = None
        self.error = None
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.listener.bind(('127.0.0.1', 0))
        self.listener.listen(1)
        self.listener.settimeout(5)
        self.port = self.listener.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        try:
            connection, _address = self.listener.accept()
            connection.settimeout(10)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(str(self._cert_path), str(self._key_path))
            context.set_servername_callback(
                lambda _sock, server_name, _ctx: setattr(self, 'sni', server_name)
            )
            tls = context.wrap_socket(connection, server_side=True)
            data = bytearray()
            while b'\r\n\r\n' not in data:
                chunk = tls.recv(65536)
                if not chunk:
                    break
                data.extend(chunk)
            head, _separator, rest = bytes(data).partition(b'\r\n\r\n')
            lines = head.decode('iso-8859-1').split('\r\n')
            headers = {}
            for line in lines[1:]:
                if ':' in line:
                    name, value = line.split(':', 1)
                    headers[name.lower()] = value.strip()
            length = int(headers.get('content-length', '0'))
            body = bytearray(rest)
            while len(body) < length:
                chunk = tls.recv(min(65536, length - len(body)))
                if not chunk:
                    break
                body.extend(chunk)
            self.request = {
                'request_line': lines[0] if lines else '',
                'headers': headers,
                'body': bytes(body),
            }
            self.received.set()
            parts = self._responder(self.request)
            if parts:
                for item in parts:
                    if isinstance(item, tuple):
                        part, delay = item
                    else:
                        part, delay = item, 0.005
                    if delay:
                        time.sleep(delay)
                    if part:
                        try:
                            tls.sendall(part)
                        except OSError:
                            break
            try:
                tls.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            tls.close()
        except Exception as exc:
            self.error = exc
        finally:
            try:
                self.listener.close()
            except OSError:
                pass

    def close(self):
        try:
            self.listener.close()
        except OSError:
            pass
        self.thread.join(timeout=5)


class VoiceAPISQL(fixture._KnowledgeDatabaseFixture):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.tls_dir_obj = tempfile.TemporaryDirectory(prefix='graphstead-voice-tls-', dir='/tmp')
        cls.addClassCleanup(cls.tls_dir_obj.cleanup)
        cls.tls_dir = pathlib.Path(cls.tls_dir_obj.name)
        cls.ca_path, cls.cert_path, cls.key_path = _make_certificates(cls.tls_dir)

    def setUp(self):
        super().setUp()
        self.main = _load_main()
        self.patches.enter_context(patch.object(self.main, 'db', self.db))
        self.patches.enter_context(patch.object(voice_api, 'db', self.db))
        self.patches.enter_context(patch.object(workspace_api, 'db', self.db))
        self.key = os.environ.get(MASTER_KEY_ENV)
        self.patches.enter_context(
            patch.dict(os.environ, {MASTER_KEY_ENV: self.key or ''}, clear=False)
        )
        self.key = self.key or 'unused-until-case'
        if not os.environ.get(MASTER_KEY_ENV):
            from cryptography.fernet import Fernet
            self.key = Fernet.generate_key().decode('ascii')
            os.environ[MASTER_KEY_ENV] = self.key
        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
        self.app = FastAPI()
        voice_api.register_voice_api(self.app, self.main.current, self.main.write_guard)
        self.editor_id = '00000000-0000-0000-0000-000000000101'
        self.viewer_id = '00000000-0000-0000-0000-000000000102'
        self.other_wid = '00000000-0000-0000-0000-000000000202'
        self.other_user_id = '00000000-0000-0000-0000-000000000203'
        self.other_nid = '00000000-0000-0000-0000-000000000303'
        self.collab_nid = '00000000-0000-0000-0000-000000000404'
        with self.db() as c:
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s),(%s,%s)',
                (
                    self.editor_id, 'synthetic-editor',
                    self.viewer_id, 'synthetic-viewer',
                ),
            )
            c.execute(
                "INSERT INTO workspace_members(workspace_id,user_id,role) "
                "VALUES(%s,%s,'editor'),(%s,%s,'viewer')",
                (DEFAULT, self.editor_id, DEFAULT, self.viewer_id),
            )
            c.execute(
                'INSERT INTO workspaces(id,name) VALUES(%s,%s)',
                (self.other_wid, 'Other workspace'),
            )
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s)',
                (self.other_user_id, 'synthetic-other-owner'),
            )
            c.execute(
                "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(%s,%s,'owner')",
                (self.other_wid, self.other_user_id),
            )
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)",
                (self.other_nid, self.other_wid, 'Other Workspace Target', 'body'),
            )
            c.execute(
                "INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)",
                (self.collab_nid, DEFAULT, 'Collaborative Target', 'body'),
            )
            c.execute(
                'INSERT INTO collaboration_documents('
                'note_id,workspace_id,epoch,seed_rev,checkpoint,checkpoint_hash,materialized_rev) '
                "VALUES(%s,%s,%s,1,%s,%s,1)",
                (self.collab_nid, DEFAULT, str(uuid.uuid4()), b'', 'synthetic'),
            )
        self.owner_client, self.owner_headers = self.new_client(OWNER)
        self.owner_wid_headers = self.owner_headers

    def new_client(self, user_id, wid=DEFAULT, csrf='synthetic-csrf'):
        token = secrets.token_hex(16)
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (self.main.digest(token), csrf, user_id),
            )
        client = TestClient(self.app, base_url=self.main.ORIGIN)
        client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        client.cookies.set('__Host-wiki', token)
        client.headers.update({
            'Origin': self.main.ORIGIN,
            'X-CSRF': csrf,
            'X-Workspace-Id': wid,
        })
        return client, {'Origin': self.main.ORIGIN, 'X-CSRF': csrf, 'X-Workspace-Id': wid}

    def voice_body(self, **changes):
        body = {
            'enabled': True,
            'base_url': 'https://speech.invalid',
            'model': 'whisper-1',
            'language': 'auto',
            'api_key': 'synthetic-secret-key-0123456789',
        }
        body.update(changes)
        return body

    def save_voice(self, client=None, **changes):
        client = client or self.owner_client
        response = client.put('/api/settings/voice', json=self.voice_body(**changes))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def preflight(self, nid=None, client=None):
        client = client or self.owner_client
        return client.get(f'/api/notes/{nid or self.nid}/transcribe')

    def audio_payload(self, mime='audio/webm', sentinel=b'AUDIO-SECRET-SENTINEL'):
        prefixes = {
            'audio/webm': b'\x1a\x45\xdf\xa3',
            'audio/ogg': b'OggS',
            'audio/mp4': b'\x00\x00\x00\x18ftypmp42',
            'audio/wav': b'RIFF\x24\x00\x00\x00WAVE',
        }
        return prefixes[mime] + sentinel * 16

    def transcribe(self, client, config, audio, *, mime='audio/webm', consent='1', extra=None):
        headers = {
            'Content-Type': mime,
            'X-Voice-Consent': consent,
            'X-Voice-Config': config or '',
        }
        if extra:
            headers.update(extra)
        return client.post(
            f'/api/notes/{self.nid}/transcribe',
            content=audio,
            headers=headers,
        )

    @contextlib.contextmanager
    def pinned_transport(self, server, *, dns_ips=('93.184.216.34',), peer_ip='93.184.216.34'):
        original_socket = socket.socket
        connections = []

        class LoopbackSocket(original_socket):
            def __init__(self, family, type_):
                super().__init__(family, type_)

            def connect(self, address):
                connections.append(address)
                return super().connect(('127.0.0.1', server.port))

            def getpeername(self):
                return (peer_ip, 443)

        def factory(*args, **kwargs):
            if (
                not kwargs
                and len(args) == 2
                and args[0] == socket.AF_INET
                and args[1] == socket.SOCK_STREAM
            ):
                return LoopbackSocket(args[0], args[1])
            return original_socket(*args, **kwargs)

        infos = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443))
            for ip in dns_ips
        ]
        real_create_default_context = ssl.create_default_context
        test_context = real_create_default_context(cafile=str(self.ca_path))
        with patch.object(socket, 'getaddrinfo', return_value=infos) as getaddrinfo, \
                patch.object(socket, 'socket', side_effect=factory), \
                patch.object(ssl, 'create_default_context', return_value=test_context):
            yield connections, getaddrinfo

    def access_version(self):
        with self.db() as c:
            return c.execute('SELECT version FROM access_version WHERE id=1').fetchone()['version']

    def voice_row(self, wid=DEFAULT):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM voice_settings WHERE workspace_id=%s',
                (wid,),
            ).fetchone()

    def stored_envelope(self, wid=DEFAULT):
        row = self.voice_row(wid)
        return EncryptedSecret(
            key_id=row['api_key_key_id'],
            version=row['api_key_version'],
            ciphertext=row['api_key_ciphertext'],
            updated_at=voice_api._utc_iso(row['updated_at']),
        )

    def test_migration_37_fresh_upgrade_constraints_trigger_and_idempotence(self):
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM schema_migrations WHERE version=37'
                ).fetchone()['n'],
                1,
            )
            self.assertEqual(
                c.execute("SELECT to_regclass('voice_settings') AS t").fetchone()['t'],
                'voice_settings',
            )
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                    "AND tgrelid='voice_settings'::regclass"
                ).fetchone()['n'],
                1,
            )
            with c.transaction():
                c.execute('INSERT INTO voice_settings(workspace_id) VALUES(%s)', (DEFAULT,))
            # Enabled requires a stored key.
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        'UPDATE voice_settings SET enabled=true WHERE workspace_id=%s',
                        (DEFAULT,),
                    )
            # Plaintext-looking ciphertext is rejected by the schema.
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''UPDATE voice_settings SET api_key_present=true,
                           api_key_ciphertext='plaintext-key', api_key_version=1,
                           api_key_key_id='sha256:0123456789abcdef',
                           base_url='https://speech.invalid/v1', model='whisper-1'
                           WHERE workspace_id=%s''',
                        (DEFAULT,),
                    )
            # Present key requires complete config and positive version.
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''UPDATE voice_settings SET api_key_present=true,
                           api_key_ciphertext='enc:v1:synthetic', api_key_version=1,
                           api_key_key_id='sha256:0123456789abcdef'
                           WHERE workspace_id=%s''',
                        (DEFAULT,),
                    )
            # Invalid model and language are rejected.
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        "UPDATE voice_settings SET model='bad model' WHERE workspace_id=%s",
                        (DEFAULT,),
                    )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        "UPDATE voice_settings SET language='fr' WHERE workspace_id=%s",
                        (DEFAULT,),
                    )
            # A structurally valid envelope row is accepted.
            with c.transaction():
                c.execute(
                    '''UPDATE voice_settings SET enabled=true, base_url='https://speech.invalid/v1',
                       model='whisper-1', api_key_present=true,
                       api_key_ciphertext='enc:v1:synthetic-envelope', api_key_version=1,
                       api_key_key_id='sha256:0123456789abcdef' WHERE workspace_id=%s''',
                    (DEFAULT,),
                )
            c.execute('DELETE FROM voice_settings WHERE workspace_id=%s', (DEFAULT,))

        before = self.access_version()
        with self.db() as c:
            c.execute('INSERT INTO voice_settings(workspace_id) VALUES(%s)', (DEFAULT,))
        after_insert = self.access_version()
        self.assertGreater(after_insert, before)
        with self.db() as c:
            c.execute(
                "UPDATE voice_settings SET updated_at=now() WHERE workspace_id=%s",
                (DEFAULT,),
            )
        after_update = self.access_version()
        self.assertGreater(after_update, after_insert)
        with self.db() as c:
            c.execute('DELETE FROM voice_settings WHERE workspace_id=%s', (DEFAULT,))
        self.assertGreater(self.access_version(), after_update)

        # Workspace isolation: two workspaces have independent rows.
        with self.db() as c:
            c.execute(
                "INSERT INTO voice_settings(workspace_id,enabled,base_url,model,language,"
                "api_key_ciphertext,api_key_version,api_key_key_id,api_key_present) "
                "VALUES(%s,true,'https://speech.invalid/v1','whisper-1','ko',"
                "'enc:v1:synthetic',1,'sha256:0123456789abcdef',true)",
                (self.other_wid,),
            )
            c.execute('INSERT INTO voice_settings(workspace_id) VALUES(%s)', (DEFAULT,))
            rows = c.execute(
                'SELECT workspace_id,language FROM voice_settings ORDER BY workspace_id'
            ).fetchall()
            self.assertEqual({str(row['workspace_id']) for row in rows},
                             {DEFAULT, self.other_wid})

        # Simulate an existing migration-36 database and upgrade through migrate().
        with self.db() as c:
            notes_before = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
            c.execute('DROP TABLE voice_settings')
            c.execute('DELETE FROM schema_migrations WHERE version=37')
            self.assertIsNone(
                c.execute("SELECT to_regclass('voice_settings') AS t").fetchone()['t']
            )
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM schema_migrations WHERE version=37'
                ).fetchone()['n'],
                1,
            )
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'],
                             notes_before)
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                    "AND tgrelid='voice_settings'::regclass"
                ).fetchone()['n'],
                1,
            )
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM voice_settings').fetchone()['n'],
                0,
            )
        source = pathlib.Path(voice_api.__file__).resolve().parent.joinpath('migrations.py').read_text()
        self.assertIn('SELECT pg_advisory_xact_lock(1737001);', source)

    def test_settings_defaults_session_csrf_origin_owner_and_workspace_isolation(self):
        response = self.owner_client.get('/api/settings/voice')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {
            'enabled': False,
            'base_url': '',
            'model': '',
            'language': 'auto',
            'api_key_present': False,
            'api_key_version': None,
            'api_key_readable': False,
            'needs_rotation': False,
        })
        self.assertIsNone(self.voice_row())

        for user_id in (self.editor_id, self.viewer_id):
            client, _headers = self.new_client(user_id)
            self.assertEqual(client.get('/api/settings/voice').status_code, 403)
            denied = client.put('/api/settings/voice', json=self.voice_body())
            self.assertEqual(denied.status_code, 403)
            self.assertEqual(denied.json()['detail'], 'Workspace owner required')
        self.assertIsNone(self.voice_row())
        before_access = self.access_version()

        # Real session / Origin / CSRF checks.
        unauthenticated = TestClient(self.app, base_url=self.main.ORIGIN)
        self.addCleanup(unauthenticated.close)
        self.assertEqual(unauthenticated.get('/api/settings/voice').status_code, 401)
        bad_origin = self.owner_client.put(
            '/api/settings/voice',
            json=self.voice_body(),
            headers={'Origin': 'https://other.invalid'},
        )
        self.assertEqual(bad_origin.status_code, 403)
        bad_csrf = self.owner_client.put(
            '/api/settings/voice',
            json=self.voice_body(),
            headers={'X-CSRF': 'wrong'},
        )
        self.assertEqual(bad_csrf.status_code, 403)
        self.assertIsNone(self.voice_row())

        saved = self.save_voice()
        self.assertTrue(saved['enabled'])
        self.assertEqual(saved['base_url'], 'https://speech.invalid/v1')
        self.assertEqual(self.voice_row()['language'], 'auto')

        # Workspace-isolated view: another workspace owner does not see this row.
        other_client, _other_headers = self.new_client(self.other_user_id, wid=self.other_wid)
        other_settings = other_client.get('/api/settings/voice')
        self.assertEqual(other_settings.status_code, 200)
        self.assertFalse(other_settings.json()['enabled'])
        self.assertEqual(other_settings.json()['base_url'], '')
        other_save = other_client.put(
            '/api/settings/voice',
            json=self.voice_body(
                base_url='https://other-speech.invalid',
                model='other-model',
                api_key='other-workspace-secret-key',
                language='ko',
            ),
        )
        self.assertEqual(other_save.status_code, 200, other_save.text)
        self.assertEqual(other_save.json()['base_url'], 'https://other-speech.invalid/v1')
        self.assertEqual(self.owner_client.get('/api/settings/voice').json()['model'], 'whisper-1')
        self.assertEqual(
            other_client.get('/api/settings/voice').json()['model'], 'other-model'
        )

    def test_settings_validation_codes_redaction_and_no_partial_mutation(self):
        invalid_json = [
            b'', b'{', b'[]', b'null', b'"x"', b'{"enabled": true}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "extra": 1}',
            b'{"enabled": "true", "base_url": "https://speech.invalid", "model": "m"}',
            b'{"enabled": true, "base_url": 5, "model": "m"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": 5}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "language": "fr"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "language": 1}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "clear_api_key": "yes"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": ""}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": 7}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": "has space"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": "has\\nnewline"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": "\\u00e9"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": "' + b'x' * 513 + b'"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "clear_api_key": true, "api_key": "secret"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "bad model", "api_key": "secret"}',
            b'{"enabled": true, "base_url": "https://speech.invalid", "model": "m", "api_key": "secret", "extra": 1}',
        ]
        sentinel = 'synthetic-input-echo-sentinel'
        before_access = self.access_version()
        for raw in invalid_json:
            with self.subTest(raw=raw):
                response = self.owner_client.put(
                    '/api/settings/voice',
                    content=raw,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(response.status_code, 400)
                self.assertIn(response.json()['detail'], {
                    'voice_configuration_invalid',
                    'voice_base_url_invalid',
                    'voice_model_invalid',
                    'voice_api_key_invalid',
                })
                self.assertNotIn(b'extra', response.content)
        self.assertIsNone(self.voice_row())
        self.assertEqual(self.access_version(), before_access)

        base_cases = [
            ({'base_url': 'http://speech.invalid'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://user:pass@speech.invalid'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid:443'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid/v1?key=' + sentinel}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid/v1#fragment'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid/other'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid/v1/'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://Speech.invalid'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://127.0.0.1'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://[::1]'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://localhost'}, 'voice_base_url_invalid'),
            ({'base_url': 'https://speech.invalid:8443'}, 'voice_base_url_invalid'),
            ({'model': ''}, 'voice_model_invalid'),
            ({'model': 'bad model'}, 'voice_model_invalid'),
            ({'model': 'x' * 129}, 'voice_model_invalid'),
            ({'api_key': ''}, 'voice_api_key_invalid'),
            ({'api_key': None}, 'voice_api_key_required'),
            ({'clear_api_key': True, 'api_key': None}, 'voice_api_key_required'),
            ({'clear_api_key': True, 'api_key': 'replacement'}, 'voice_configuration_invalid'),
            ({'api_key': 'a' * 513}, 'voice_api_key_invalid'),
            ({'api_key': 'tab\tkey'}, 'voice_api_key_invalid'),
            ({'api_key': 'unicode-\u00e9'}, 'voice_api_key_invalid'),
        ]
        for changes, detail in base_cases:
            with self.subTest(changes=changes):
                response = self.owner_client.put(
                    '/api/settings/voice',
                    json=self.voice_body(**changes),
                )
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(response.json()['detail'], detail)
                self.assertNotIn(sentinel, response.text)
        self.assertIsNone(self.voice_row())
        self.assertEqual(self.access_version(), before_access)

        # Missing required enabled/base_url/model fields.
        for body in (
            {'enabled': True},
            {'base_url': 'https://speech.invalid', 'model': 'm', 'api_key': 'key'},
            {'enabled': True, 'model': 'm', 'api_key': 'key'},
            {'enabled': True, 'base_url': 'https://speech.invalid', 'api_key': 'key'},
        ):
            response = self.owner_client.put('/api/settings/voice', json=body)
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json()['detail'], 'voice_configuration_invalid')
        self.assertIsNone(self.voice_row())

    def test_settings_save_redaction_custody_and_no_network_under_lock(self):
        plaintext = 'synthetic-super-secret-voice-key-0123456789'
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        root = logging.getLogger()
        root.addHandler(handler)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        held_locks = []
        original_mutation = workspace_api.mutation

        @contextlib.contextmanager
        def observing_mutation(scope, admin=True):
            with original_mutation(scope, admin) as c:
                with self.db() as other:
                    got = other.execute(
                        'SELECT pg_try_advisory_xact_lock(%s) AS ok', (POLICY_LOCK,)
                    ).fetchone()['ok']
                held_locks.append(got)
                yield c

        try:
            with patch.object(voice_api, 'mutation', observing_mutation), \
                    patch.object(socket, 'socket', side_effect=AssertionError('network used')), \
                    patch.object(socket, 'getaddrinfo', side_effect=AssertionError('dns used')):
                response = self.owner_client.put(
                    '/api/settings/voice',
                    json=self.voice_body(api_key=plaintext, language='ko'),
                )
                self.assertEqual(response.status_code, 200, response.text)
                saved = response.json()
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)
        self.assertEqual(held_locks, [False])
        serialized = json.dumps(saved)
        self.assertEqual(serialized.count(plaintext), 0)
        self.assertNotIn('api_key_ciphertext', serialized)
        self.assertNotIn('api_key_key_id', serialized)
        self.assertEqual(saved['base_url'], 'https://speech.invalid/v1')
        self.assertEqual(saved['language'], 'ko')
        self.assertTrue(saved['api_key_present'])
        self.assertEqual(saved['api_key_version'], 1)
        self.assertTrue(saved['api_key_readable'])
        self.assertFalse(saved['needs_rotation'])
        stored = self.voice_row()
        self.assertTrue(stored['api_key_ciphertext'].startswith('enc:v1:'))
        self.assertRegex(stored['api_key_key_id'], r'^sha256:[0-9a-f]{16}$')
        self.assertEqual(str(stored['updated_by']), OWNER)
        self.assertNotIn(plaintext, json.dumps(dict(stored), default=str))
        self.assertNotIn(stored['api_key_ciphertext'], serialized)
        self.assertNotIn(plaintext, stream.getvalue())
        self.assertNotIn(stored['api_key_ciphertext'], stream.getvalue())
        envelope = self.stored_envelope()
        decrypted = decrypt_secret(envelope)
        try:
            self.assertEqual(bytes(decrypted), plaintext.encode('utf-8'))
        finally:
            scrub_bytearray(decrypted)

        before = dict(self.voice_row())
        before_access = self.access_version()
        fetched = self.owner_client.get('/api/settings/voice')
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(dict(self.voice_row()), before)
        self.assertEqual(self.access_version(), before_access)
        self.assertNotIn(plaintext, fetched.text)
        self.assertNotIn(stored['api_key_ciphertext'], fetched.text)
        self.assertNotIn(stored['api_key_key_id'], fetched.text)

        # Origin change requires a new key and leaves no partial mutation.
        changed = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': True,
                'base_url': 'https://other-speech.invalid',
                'model': 'whisper-1',
                'language': 'ko',
            },
        )
        self.assertEqual(changed.status_code, 400)
        self.assertEqual(changed.json()['detail'], 'voice_api_key_required')
        self.assertEqual(dict(self.voice_row()), before)
        self.assertEqual(self.access_version(), before_access)

        # Same canonical origin omits api_key and retains the encrypted key.
        retained = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': True,
                'base_url': 'https://speech.invalid/v1',
                'model': 'whisper-large',
                'language': 'ko',
            },
        )
        self.assertEqual(retained.status_code, 200, retained.text)
        self.assertEqual(retained.json()['api_key_version'], 1)
        self.assertEqual(self.voice_row()['api_key_ciphertext'], stored['api_key_ciphertext'])
        self.assertEqual(self.voice_row()['model'], 'whisper-large')

        # Replacement encrypts without decrypting the old key.
        replacement = 'synthetic-second-secret-key-9876543210'
        with patch.object(voice_api, 'decrypt_secret', side_effect=AssertionError('old decrypt used')):
            replaced = self.owner_client.put(
                '/api/settings/voice',
                json=self.voice_body(api_key=replacement),
            )
        self.assertEqual(replaced.status_code, 200, replaced.text)
        self.assertEqual(replaced.json()['api_key_version'], 2)
        self.assertNotIn(replacement, replaced.text)
        decrypted = decrypt_secret(self.stored_envelope())
        try:
            self.assertEqual(bytes(decrypted), replacement.encode('utf-8'))
        finally:
            scrub_bytearray(decrypted)

    def test_settings_rotation_unreadable_disable_clear_and_missing_key(self):
        from cryptography.fernet import Fernet

        initial = 'synthetic-first-secret-key'
        self.save_voice(api_key=initial)
        key_a = os.environ[MASTER_KEY_ENV]
        key_b = Fernet.generate_key().decode('ascii')
        key_c = Fernet.generate_key().decode('ascii')
        initial_row = dict(self.voice_row())
        before_probe_access = self.access_version()

        # Existing envelope under previous master key is readable but flagged
        # for rotation; GET performs no database writes.
        os.environ[MASTER_KEY_ENV] = key_b
        os.environ[PREVIOUS_MASTER_KEY_ENV] = key_a
        probe = self.owner_client.get('/api/settings/voice')
        self.assertEqual(probe.status_code, 200)
        self.assertTrue(probe.json()['api_key_readable'])
        self.assertTrue(probe.json()['needs_rotation'])
        self.assertEqual(dict(self.voice_row()), initial_row)
        self.assertEqual(self.access_version(), before_probe_access)

        # Retained-key save rotates the envelope under the current master key.
        rotated_response = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': True,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-1',
                'language': 'auto',
            },
        )
        self.assertEqual(rotated_response.status_code, 200, rotated_response.text)
        rotated = rotated_response.json()
        self.assertEqual(rotated['api_key_version'], 2)
        self.assertTrue(rotated['api_key_readable'])
        self.assertFalse(rotated['needs_rotation'])
        rotated_row = dict(self.voice_row())
        self.assertNotEqual(rotated_row['api_key_ciphertext'],
                            initial_row['api_key_ciphertext'])
        self.assertNotEqual(rotated_row['api_key_key_id'],
                            initial_row['api_key_key_id'])
        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
        decrypted = decrypt_secret(self.stored_envelope())
        try:
            self.assertEqual(bytes(decrypted), initial.encode('utf-8'))
        finally:
            scrub_bytearray(decrypted)

        # Unreadable old key under a new current key with no previous key.
        os.environ[MASTER_KEY_ENV] = key_c
        before_unreadable = dict(self.voice_row())
        before_access_unreadable = self.access_version()
        get_unreadable = self.owner_client.get('/api/settings/voice')
        self.assertEqual(get_unreadable.status_code, 200)
        self.assertFalse(get_unreadable.json()['api_key_readable'])
        self.assertFalse(get_unreadable.json()['needs_rotation'])
        self.assertEqual(dict(self.voice_row()), before_unreadable)
        self.assertEqual(self.access_version(), before_access_unreadable)

        failed_retain = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': True,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-1',
                'language': 'auto',
            },
        )
        self.assertEqual(failed_retain.status_code, 503)
        self.assertEqual(failed_retain.json()['detail'], 'llm_credential_unreadable')
        self.assertEqual(dict(self.voice_row()), before_unreadable)
        self.assertEqual(self.access_version(), before_access_unreadable)

        # Disable is allowed even while retained key is unreadable.
        disabled = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': False,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-1',
                'language': 'auto',
            },
        )
        self.assertEqual(disabled.status_code, 200, disabled.text)
        self.assertFalse(disabled.json()['enabled'])
        self.assertTrue(disabled.json()['api_key_present'])
        self.assertEqual(disabled.json()['api_key_version'],
                         before_unreadable['api_key_version'])
        self.assertEqual(self.voice_row()['api_key_ciphertext'],
                         before_unreadable['api_key_ciphertext'])

        # Clear while disabled resets the entire row without any decrypt.
        with patch.object(
            voice_api, 'decrypt_secret', side_effect=AssertionError('decrypt used')
        ):
            cleared = self.owner_client.put(
                '/api/settings/voice',
                json={
                    'enabled': False,
                    'base_url': '',
                    'model': '',
                    'clear_api_key': True,
                },
            )
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertEqual(cleared.json(), {
            'enabled': False,
            'base_url': '',
            'model': '',
            'language': 'auto',
            'api_key_present': False,
            'api_key_version': None,
            'api_key_readable': False,
            'needs_rotation': False,
        })
        cleared_row = self.voice_row()
        self.assertEqual(cleared_row['api_key_ciphertext'], '')
        self.assertIsNone(cleared_row['api_key_version'])
        self.assertEqual(cleared_row['api_key_key_id'], '')
        self.assertFalse(cleared_row['api_key_present'])
        self.assertEqual(cleared_row['base_url'], '')
        self.assertEqual(cleared_row['model'], '')

        # Replacement is allowed without decrypting an unreadable old envelope.
        os.environ[MASTER_KEY_ENV] = key_c
        self.save_voice(api_key='synthetic-key-c-secret')
        os.environ[MASTER_KEY_ENV] = key_b
        # Row now holds a key_c envelope, unreadable under key_b.
        with patch.object(
            voice_api, 'decrypt_secret', side_effect=AssertionError('old decrypt used')
        ):
            replaced_unreadable = self.owner_client.put(
                '/api/settings/voice',
                json=self.voice_body(api_key='synthetic-replacement-under-b'),
            )
        self.assertEqual(replaced_unreadable.status_code, 200, replaced_unreadable.text)
        self.assertTrue(replaced_unreadable.json()['api_key_readable'])
        self.assertEqual(replaced_unreadable.json()['api_key_version'], 2)
        decrypted = decrypt_secret(self.stored_envelope())
        try:
            self.assertEqual(bytes(decrypted), b'synthetic-replacement-under-b')
        finally:
            scrub_bytearray(decrypted)

        # Missing master key fails closed for writes with zero mutation,
        # while GET and disabling remain usable for recovery.
        before_missing = dict(self.voice_row())
        before_access_missing = self.access_version()
        os.environ.pop(MASTER_KEY_ENV, None)
        probe_missing = self.owner_client.get('/api/settings/voice')
        self.assertEqual(probe_missing.status_code, 200)
        self.assertFalse(probe_missing.json()['api_key_readable'])
        self.assertEqual(dict(self.voice_row()), before_missing)
        self.assertEqual(self.access_version(), before_access_missing)
        new_key_blocked = self.owner_client.put(
            '/api/settings/voice',
            json=self.voice_body(api_key='synthetic-new-under-missing'),
        )
        self.assertEqual(new_key_blocked.status_code, 503)
        self.assertEqual(new_key_blocked.json()['detail'], 'llm_encryption_key_unavailable')
        retain_blocked = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': True,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-1',
                'language': 'auto',
            },
        )
        self.assertEqual(retain_blocked.status_code, 503)
        self.assertEqual(retain_blocked.json()['detail'], 'llm_encryption_key_unavailable')
        self.assertEqual(dict(self.voice_row()), before_missing)
        self.assertEqual(self.access_version(), before_access_missing)
        disable_missing = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': False,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-1',
                'language': 'auto',
            },
        )
        self.assertEqual(disable_missing.status_code, 200, disable_missing.text)
        self.assertFalse(disable_missing.json()['enabled'])
        self.assertEqual(self.voice_row()['api_key_ciphertext'],
                         before_missing['api_key_ciphertext'])

    def test_permissions_policy_workspace_shell_only(self):
        main = _load_main()
        client = TestClient(main.app, base_url=main.ORIGIN)
        self.addCleanup(client.close)
        for method, path in (
            ('GET', '/'),
            ('GET', '/s/synthetic-token'),
            ('GET', '/missing-page'),
            ('POST', '/'),
        ):
            response = client.request(method, path)
            policy = response.headers.get('permissions-policy', '')
            self.assertIn('camera=()', policy)
            self.assertIn('geolocation=()', policy)
            if method == 'GET' and path == '/':
                self.assertIn('microphone=(self)', policy)
                self.assertNotIn('microphone=()', policy)
            else:
                self.assertIn('microphone=()', policy)
                self.assertNotIn('microphone=(self)', policy)
            if response.status_code < 500:
                self.assertIn("default-src 'self'", response.headers.get('content-security-policy', ''))

    def test_preflight_access_matrix_and_config_states(self):
        response = self.preflight()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {
            'enabled': False,
            'ready': False,
            'config_version': None,
        })
        self.assertEqual(set(response.json()), {'enabled', 'ready', 'config_version'})

        # Real session and authorization matrix.
        unauthenticated = TestClient(self.app, base_url=self.main.ORIGIN)
        self.addCleanup(unauthenticated.close)
        self.assertEqual(
            unauthenticated.get(f'/api/notes/{self.nid}/transcribe').status_code, 401
        )
        viewer_client, _ = self.new_client(self.viewer_id)
        self.assertEqual(viewer_client.get(f'/api/notes/{self.nid}/transcribe').status_code, 403)
        editor_client, _ = self.new_client(self.editor_id)
        editor_preflight = editor_client.get(f'/api/notes/{self.nid}/transcribe')
        self.assertEqual(editor_preflight.status_code, 200)
        self.assertFalse(editor_preflight.json()['enabled'])

        missing = str(uuid.uuid4())
        self.assertEqual(self.preflight(missing).status_code, 404)
        self.assertEqual(self.preflight(self.other_nid).status_code, 404)
        other_client, _ = self.new_client(self.other_user_id, wid=self.other_wid)
        self.assertEqual(
            other_client.get(f'/api/notes/{self.nid}/transcribe').status_code, 404
        )
        collab = self.preflight(self.collab_nid)
        self.assertEqual(collab.status_code, 409)
        self.assertEqual(collab.json()['detail'], 'collaboration_required')

        # Cross-workspace direct share still fails live workspace equality.
        other_note = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (other_note, self.other_wid, 'Cross Shared', 'body'),
            )
            c.execute(
                'INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,%s,%s)',
                (other_note, self.editor_id, 'editor', OWNER),
            )
        self.assertEqual(self.preflight(other_note, client=editor_client).status_code, 404)

        saved = self.save_voice()
        self.assertTrue(saved['enabled'])
        ready = self.preflight()
        self.assertEqual(ready.status_code, 200)
        body = ready.json()
        self.assertEqual(set(body), {'enabled', 'ready', 'config_version'})
        self.assertTrue(body['enabled'])
        self.assertTrue(body['ready'])
        self.assertIsInstance(body['config_version'], str)
        self.assertEqual(len(body['config_version']), 32)
        self.assertNotIn('synthetic-secret-key', ready.text)
        self.assertNotIn('speech.invalid', ready.text)
        first_version = body['config_version']
        self.save_voice(model='whisper-2')
        second_version = self.preflight().json()['config_version']
        self.assertNotEqual(first_version, second_version)
        self.assertNotIn('whisper-2', self.preflight().text)

        # Disabled config returns disabled before version mismatch.
        disabled_save = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': False,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-2',
                'language': 'auto',
            },
        )
        self.assertEqual(disabled_save.status_code, 200, disabled_save.text)
        self.assertFalse(disabled_save.json()['enabled'])
        disabled_post = self.transcribe(
            self.owner_client, 'mismatch', self.audio_payload(), consent='1', extra={}
        )
        self.assertEqual(disabled_post.status_code, 409)
        self.assertEqual(disabled_post.json()['detail'], 'voice_disabled')

        # Unconfigured row: enabled but invalid base URL in storage.
        with self.db() as c:
            c.execute(
                "UPDATE voice_settings SET enabled=true, base_url='http://invalid', "
                "model='whisper-2' WHERE workspace_id=%s",
                (DEFAULT,),
            )
        unconfigured_preflight = self.preflight()
        self.assertEqual(unconfigured_preflight.status_code, 200)
        self.assertTrue(unconfigured_preflight.json()['enabled'])
        self.assertFalse(unconfigured_preflight.json()['ready'])
        unconfigured_post = self.transcribe(
            self.owner_client,
            unconfigured_preflight.json()['config_version'],
            self.audio_payload(),
        )
        self.assertEqual(unconfigured_post.status_code, 409)
        self.assertEqual(unconfigured_post.json()['detail'], 'voice_unconfigured')

        # Restore valid config then test unreadable key and missing master key.
        self.save_voice(base_url='https://speech.invalid', model='whisper-2', api_key='secret-2')
        from cryptography.fernet import Fernet
        os.environ[MASTER_KEY_ENV] = Fernet.generate_key().decode('ascii')
        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
        unreadable_preflight = self.preflight()
        self.assertTrue(unreadable_preflight.json()['enabled'])
        self.assertFalse(unreadable_preflight.json()['ready'])
        unreadable_post = self.transcribe(
            self.owner_client,
            unreadable_preflight.json()['config_version'],
            self.audio_payload(),
        )
        self.assertEqual(unreadable_post.status_code, 503)
        self.assertEqual(unreadable_post.json()['detail'], 'llm_credential_unreadable')
        os.environ.pop(MASTER_KEY_ENV, None)
        missing_preflight = self.preflight()
        self.assertTrue(missing_preflight.json()['enabled'])
        self.assertFalse(missing_preflight.json()['ready'])
        missing_post = self.transcribe(
            self.owner_client,
            missing_preflight.json()['config_version'],
            self.audio_payload(),
        )
        self.assertEqual(missing_post.status_code, 503)
        self.assertEqual(missing_post.json()['detail'], 'llm_encryption_key_unavailable')

        # Restore key and verify editor/viewer/missing/collaboration POST checks.
        os.environ[MASTER_KEY_ENV] = self.key
        disable_for_access = self.owner_client.put(
            '/api/settings/voice',
            json={
                'enabled': False,
                'base_url': 'https://speech.invalid',
                'model': 'whisper-2',
                'language': 'auto',
            },
        )
        self.assertEqual(disable_for_access.status_code, 200, disable_for_access.text)
        editor_client, _ = self.new_client(self.editor_id)
        editor_post = self.transcribe(
            editor_client,
            self.preflight().json()['config_version'],
            self.audio_payload(),
        )
        self.assertEqual(editor_post.status_code, 409)
        self.assertEqual(editor_post.json()['detail'], 'voice_disabled')
        viewer_post = self.transcribe(
            viewer_client,
            self.preflight().json()['config_version'],
            self.audio_payload(),
        )
        self.assertEqual(viewer_post.status_code, 403)
        # Use collaborative target for the POST collaboration check.
        collab_response = self.owner_client.post(
            f'/api/notes/{self.collab_nid}/transcribe',
            content=self.audio_payload(),
            headers={
                'Content-Type': 'audio/webm',
                'X-Voice-Consent': '1',
                'X-Voice-Config': self.preflight().json()['config_version'],
            },
        )
        self.assertEqual(collab_response.status_code, 409)
        self.assertEqual(collab_response.json()['detail'], 'collaboration_required')
        # Missing note and cross-workspace note POSTs.
        missing_post = self.owner_client.post(
            f'/api/notes/{missing}/transcribe',
            content=self.audio_payload(),
            headers={
                'Content-Type': 'audio/webm',
                'X-Voice-Consent': '1',
                'X-Voice-Config': self.preflight().json()['config_version'],
            },
        )
        self.assertEqual(missing_post.status_code, 404)

    def test_request_validation_headers_mime_magic_and_size_caps(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        valid_audio = self.audio_payload()

        missing_consent = self.transcribe(self.owner_client, config, valid_audio, consent='')
        self.assertEqual(missing_consent.status_code, 403)
        self.assertEqual(missing_consent.json()['detail'], 'voice_consent_required')
        wrong_consent = self.transcribe(self.owner_client, config, valid_audio, consent='true')
        self.assertEqual(wrong_consent.status_code, 403)

        mismatch = self.transcribe(self.owner_client, 'wrong-config', valid_audio)
        self.assertEqual(mismatch.status_code, 409)
        self.assertEqual(mismatch.json()['detail'], 'voice_config_changed')
        missing_config = self.transcribe(self.owner_client, None, valid_audio)
        self.assertEqual(missing_config.status_code, 409)
        self.assertEqual(missing_config.json()['detail'], 'voice_config_changed')

        for duration in ('0', '120001', '-1', 'abc', '1.5', ''):
            bad_duration = self.transcribe(
                self.owner_client,
                config,
                valid_audio,
                extra={'X-Voice-Duration-Ms': duration},
            )
            self.assertEqual(bad_duration.status_code, 400, duration)
            self.assertEqual(bad_duration.json()['detail'], 'voice_audio_invalid')

        encoded = self.transcribe(
            self.owner_client,
            config,
            valid_audio,
            extra={'Content-Encoding': 'gzip'},
        )
        self.assertEqual(encoded.status_code, 400)
        self.assertEqual(encoded.json()['detail'], 'voice_audio_invalid')

        for mime in ('text/plain', 'audio/flac', 'application/octet-stream'):
            bad_mime = self.transcribe(self.owner_client, config, valid_audio, mime=mime)
            self.assertEqual(bad_mime.status_code, 415, mime)
            self.assertEqual(bad_mime.json()['detail'], 'voice_format_invalid')

        mismatch_pairs = [
            ('audio/webm', b'OggS' + b'x' * 32),
            ('audio/ogg', b'\x1a\x45\xdf\xa3' + b'x' * 32),
            ('audio/mp4', b'\x00\x00\x00\x18notftyp'),
            ('audio/wav', b'RIFF\x00\x00\x00\x00NOPE'),
        ]
        for mime, audio in mismatch_pairs:
            mismatch_response = self.transcribe(self.owner_client, config, audio, mime=mime)
            self.assertEqual(mismatch_response.status_code, 415, mime)
            self.assertEqual(mismatch_response.json()['detail'], 'voice_format_invalid')

        empty_body = self.owner_client.post(
            f'/api/notes/{self.nid}/transcribe',
            content=b'',
            headers={
                'Content-Type': 'audio/webm',
                'X-Voice-Consent': '1',
                'X-Voice-Config': config,
            },
        )
        self.assertEqual(empty_body.status_code, 400)
        self.assertEqual(empty_body.json()['detail'], 'voice_audio_invalid')

        # Declared Content-Length over 4 MiB.
        oversized = b'\x1a\x45\xdf\xa3' + b'a' * (4 * 1024 * 1024 - 3)
        declared = self.transcribe(self.owner_client, config, oversized)
        self.assertEqual(declared.status_code, 413)
        self.assertEqual(declared.json()['detail'], 'voice_too_large')

        # Chunked transfer without Content-Length exceeding the bound.
        def oversized_chunks():
            yield b'\x1a\x45\xdf\xa3'
            for _ in range(5):
                yield b'b' * (1024 * 1024)

        chunked = self.owner_client.post(
            f'/api/notes/{self.nid}/transcribe',
            content=oversized_chunks(),
            headers={
                'Content-Type': 'audio/webm',
                'X-Voice-Consent': '1',
                'X-Voice-Config': config,
            },
        )
        self.assertEqual(chunked.status_code, 413)
        self.assertEqual(chunked.json()['detail'], 'voice_too_large')

        # MIME parameters are normalized, and all four magic families match.
        self.assertTrue(voice_api._magic_matches('audio/webm', bytearray(b'\x1a\x45\xdf\xa3x')))
        self.assertTrue(voice_api._magic_matches('audio/ogg', bytearray(b'OggSx')))
        self.assertTrue(voice_api._magic_matches('audio/mp4', bytearray(b'\x00\x00\x00\x18ftyp')))
        self.assertTrue(
            voice_api._magic_matches('audio/wav', bytearray(b'RIFF\x00\x00\x00\x00WAVE'))
        )

    def test_pinned_tls_success_host_sni_multipart_auto_language_and_chunked(self):
        self.save_voice(
            base_url='https://speech.invalid',
            model='whisper-1',
            language='auto',
        )
        config = self.preflight().json()['config_version']
        body = json.dumps({'text': '  synthetic transcript  '}).encode('utf-8')
        server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: _raw_response(body, chunked=True),
        )
        try:
            with self.pinned_transport(
                server,
                dns_ips=('93.184.216.34', '8.8.8.8'),
            ) as (connections, _getaddrinfo):
                audio = self.audio_payload('audio/webm')
                response = self.transcribe(
                    self.owner_client,
                    config,
                    audio,
                    mime='audio/webm; codecs=opus',
                    extra={'X-Voice-Duration-Ms': '120000'},
                )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {'text': 'synthetic transcript'})
            self.assertEqual(server.sni, 'speech.invalid')
            self.assertEqual(connections, [('93.184.216.34', 443)])
            request = server.request
            self.assertEqual(
                request['request_line'],
                'POST /v1/audio/transcriptions HTTP/1.1',
            )
            self.assertEqual(request['headers']['host'], 'speech.invalid')
            self.assertEqual(
                request['headers']['authorization'],
                'Bearer synthetic-secret-key-0123456789',
            )
            self.assertEqual(request['headers']['accept-encoding'], 'identity')
            self.assertIn('multipart/form-data; boundary=', request['headers']['content-type'])
            boundary = request['headers']['content-type'].split('boundary=', 1)[1]
            raw = request['body']
            self.assertIn(f'--{boundary}\r\n'.encode(), raw)
            self.assertIn(
                b'Content-Disposition: form-data; name="file"; filename="dictation.webm"\r\n',
                raw,
            )
            self.assertIn(b'Content-Type: audio/webm\r\n', raw)
            self.assertIn(b'name="model"\r\n\r\nwhisper-1\r\n', raw)
            self.assertIn(b'name="response_format"\r\n\r\njson\r\n', raw)
            self.assertNotIn(b'name="language"', raw)
            self.assertIn(audio, raw)
            self.assertNotIn(self.nid.encode('ascii'), raw)
            self.assertNotIn(b'Synthetic', raw)
        finally:
            server.close()

        # Non-default language and Ogg MIME use fixed filename and bare MIME.
        self.save_voice(
            base_url='https://speech.invalid',
            model='whisper-1',
            language='ko',
        )
        config = self.preflight().json()['config_version']
        server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: _raw_response(json.dumps({'text': '안녕하세요'}).encode('utf-8')),
        )
        try:
            with self.pinned_transport(server):
                response = self.transcribe(
                    self.owner_client,
                    config,
                    self.audio_payload('audio/ogg'),
                    mime='audio/ogg; codecs=opus',
                )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {'text': '안녕하세요'})
            raw = server.request['body']
            self.assertIn(
                b'Content-Disposition: form-data; name="file"; filename="dictation.ogg"\r\n',
                raw,
            )
            self.assertIn(b'Content-Type: audio/ogg\r\n', raw)
            self.assertIn(b'name="language"\r\n\r\nko\r\n', raw)
        finally:
            server.close()

    def test_pinned_dns_mixed_unsafe_and_peer_verification_rejection(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        audio = self.audio_payload()

        def request_with_dns(infos=None, side_effect=None):
            kwargs = {'side_effect': side_effect} if side_effect else {'return_value': infos}
            with patch.object(socket, 'getaddrinfo', **kwargs) as getaddrinfo, \
                    patch.object(socket, 'socket', side_effect=AssertionError('socket opened')):
                response = self.transcribe(self.owner_client, config, audio)
            return response, getaddrinfo

        public = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))
        loopback = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))
        private = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.0.0.8', 443))
        for infos in (
            [public, loopback],
            [loopback],
            [private],
            [],
        ):
            response, getaddrinfo = request_with_dns(infos=infos)
            self.assertEqual(response.status_code, 503, response.text)
            self.assertEqual(response.json()['detail'], 'voice_endpoint_blocked')
            getaddrinfo.assert_called_once_with(
                'speech.invalid', 443, type=socket.SOCK_STREAM
            )
        response, getaddrinfo = request_with_dns(
            side_effect=OSError('synthetic dns failure')
        )
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()['detail'], 'voice_endpoint_blocked')

        # Peer IP must match the pinned first validated address before TLS/send.
        class MismatchSocket:
            def settimeout(self, _timeout):
                pass

            def connect(self, _address):
                pass

            def getpeername(self):
                return ('8.8.4.4', 443)

            def shutdown(self, _how):
                pass

            def close(self):
                pass

        infos = [
            public,
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443)),
        ]
        with patch.object(socket, 'getaddrinfo', return_value=infos), \
                patch.object(socket, 'socket', return_value=MismatchSocket()), \
                patch.object(ssl, 'create_default_context') as tls_context:
            response = self.transcribe(self.owner_client, config, audio)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()['detail'], 'voice_endpoint_blocked')
        tls_context.assert_not_called()

        # A different validated-but-not-pinned peer is also rejected.
        class OtherPeerSocket(MismatchSocket):
            def getpeername(self):
                return ('8.8.8.8', 443)

        with patch.object(socket, 'getaddrinfo', return_value=infos), \
                patch.object(socket, 'socket', return_value=OtherPeerSocket()), \
                patch.object(ssl, 'create_default_context') as tls_context:
            response = self.transcribe(self.owner_client, config, audio)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()['detail'], 'voice_endpoint_blocked')
        tls_context.assert_not_called()

    def test_settings_put_db_blocks_run_off_event_loop_while_lock_contended(self):
        token = secrets.token_hex(16)
        csrf = 'synthetic-async-csrf'
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (self.main.digest(token), csrf, OWNER),
            )
        locked = threading.Event()
        release = threading.Event()
        holder_errors = []

        def hold_shared_lock():
            try:
                with self.db() as c:
                    c.execute(
                        'SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,)
                    )
                    locked.set()
                    release.wait(5)
            except Exception as exc:
                holder_errors.append(exc)

        holder_thread = threading.Thread(target=hold_shared_lock, daemon=True)
        holder_thread.start()
        self.assertTrue(locked.wait(2))
        watchdog = threading.Timer(3.0, release.set)
        watchdog.start()
        try:
            async def scenario():
                headers = {
                    'Origin': self.main.ORIGIN,
                    'X-CSRF': csrf,
                    'X-Workspace-Id': DEFAULT,
                    'Cookie': f'__Host-wiki={token}',
                }
                ticks = []

                async def ticker():
                    while True:
                        ticks.append(time.monotonic())
                        await asyncio.sleep(0.02)

                def waiting_holders():
                    with self.db() as probe:
                        return probe.execute(
                            "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' "
                            'AND objid=%s AND NOT granted',
                            (POLICY_LOCK,),
                        ).fetchone()['n']

                tick_task = asyncio.create_task(ticker())
                transport = httpx.ASGITransport(app=self.app)
                try:
                    async with httpx.AsyncClient(
                        transport=transport,
                        base_url=self.main.ORIGIN,
                    ) as client:
                        put_task = asyncio.create_task(
                            client.put(
                                '/api/settings/voice',
                                json=self.voice_body(),
                                headers=headers,
                            )
                        )
                        waiter_seen = False
                        for _ in range(50):
                            if put_task.done():
                                break
                            if await asyncio.to_thread(waiting_holders):
                                waiter_seen = True
                                break
                            await asyncio.sleep(0.02)
                        self.assertTrue(waiter_seen)
                        self.assertFalse(put_task.done())
                        before = len(ticks)
                        await asyncio.sleep(0.15)
                        during = len(ticks) - before
                        self.assertGreaterEqual(during, 3)
                        self.assertFalse(put_task.done())
                        release.set()
                        response = await asyncio.wait_for(put_task, timeout=2.0)
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.json()['model'], 'whisper-1')
                finally:
                    tick_task.cancel()
                    with contextlib.suppress(BaseException):
                        await tick_task

            asyncio.run(scenario())
        finally:
            release.set()
            watchdog.cancel()
            holder_thread.join(timeout=3)
        self.assertFalse(holder_errors)
        self.assertEqual(self.voice_row()['model'], 'whisper-1')

    @contextlib.contextmanager
    def paused_provider_cleanup(self, threshold):
        paused = threading.Event()
        release = threading.Event()
        closed = threading.Event()
        captured = {}
        holders = []
        original_scrub = voice_api.scrub_bytearray
        original_provider = voice_api._provider_transcription
        original_holder = voice_api._SocketHolder

        def paused_scrub(buffer):
            if len(buffer) >= threshold and not paused.is_set():
                paused.set()
                release.wait(10)
            return original_scrub(buffer)

        def capturing_provider(*args, **kwargs):
            captured['audio'] = kwargs['audio']
            captured['api_key'] = kwargs['api_key']
            return original_provider(*args, **kwargs)

        class TrackingHolder(original_holder):
            def __init__(self):
                super().__init__()
                self.tracked_sockets = []
                holders.append(self)

            def add(self, sock):
                self.tracked_sockets.append(sock)
                return super().add(sock)

            def close(self):
                super().close()
                closed.set()

        state = {
            'paused': paused,
            'release': release,
            'closed': closed,
            'captured': captured,
            'holders': holders,
        }
        with patch.object(voice_api, '_SocketHolder', TrackingHolder), \
                patch.object(
                    voice_api, '_provider_transcription',
                    side_effect=capturing_provider,
                ), \
                patch.object(
                    voice_api, 'scrub_bytearray', side_effect=paused_scrub,
                ):
            try:
                yield state
            finally:
                release.set()

    def test_provider_timeout_defers_buffer_and_slot_until_worker_finishes(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        audio_payload = (
            b'\x1a\x45\xdf\xa3' + b'CLEANUP-RACE-AUDIO-SENTINEL' * 80
        )
        with self.paused_provider_cleanup(len(audio_payload) + 100) as state, \
                patch.object(
                    voice_api, '_PROVIDER_OVERALL_TIMEOUT_SECONDS', 0.2
                ), \
                patch.object(
                    voice_api, '_PROVIDER_CLEANUP_GRACE_SECONDS', 0.15
                ), \
                patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
            server = _TLSMockServer(
                self.ca_path,
                self.cert_path,
                self.key_path,
                lambda _request: _raw_response(b'{"text":"cleanup race"}'),
            )
            try:
                with self.pinned_transport(server):
                    started = time.monotonic()
                    response = self.transcribe(
                        self.owner_client, config, audio_payload
                    )
                    elapsed = time.monotonic() - started
                self.assertEqual(response.status_code, 504, response.text)
                self.assertEqual(response.json()['detail'], 'voice_timeout')
                self.assertTrue(state['paused'].is_set())
                self.assertTrue(state['closed'].is_set())
                self.assertLess(elapsed, 0.8)
                self.assertEqual(len(state['holders']), 1)
                self.assertTrue(state['holders'][0]._closed)
                self.assertEqual(state['holders'][0]._sockets, [])
                for sock in state['holders'][0].tracked_sockets:
                    self.assertEqual(sock.fileno(), -1)
                self.assertEqual(voice_api._ACTIVE_TRANSCRIPTIONS, 1)
                self.assertEqual(
                    len(state['captured']['audio']), len(audio_payload)
                )
                self.assertGreater(len(state['captured']['api_key']), 0)
                busy = self.transcribe(
                    self.owner_client, config, self.audio_payload()
                )
                self.assertEqual(busy.status_code, 429)
                self.assertEqual(busy.json()['detail'], 'voice_busy')
                self.assertEqual(voice_api._ACTIVE_TRANSCRIPTIONS, 1)
                self.assertEqual(
                    len(state['captured']['audio']), len(audio_payload)
                )
                self.assertGreater(len(state['captured']['api_key']), 0)
                state['release'].set()
                wait_deadline = time.monotonic() + 2.0
                while time.monotonic() < wait_deadline:
                    if (
                        voice_api._ACTIVE_TRANSCRIPTIONS == 0
                        and not voice_api._DEFERRED_PROVIDER_TASKS
                        and len(state['captured']['audio']) == 0
                        and len(state['captured']['api_key']) == 0
                    ):
                        break
                    time.sleep(0.01)
                self.assertEqual(voice_api._ACTIVE_TRANSCRIPTIONS, 0)
                self.assertFalse(voice_api._DEFERRED_PROVIDER_TASKS)
                self.assertEqual(len(state['captured']['audio']), 0)
                self.assertEqual(len(state['captured']['api_key']), 0)
            finally:
                state['release'].set()
                server.close()
        fast_server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: _raw_response(b'{"text":"after cleanup"}'),
        )
        try:
            with self.pinned_transport(fast_server), \
                    patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
                followup = self.transcribe(
                    self.owner_client, config, self.audio_payload()
                )
            self.assertEqual(followup.status_code, 200, followup.text)
            self.assertEqual(followup.json(), {'text': 'after cleanup'})
        finally:
            fast_server.close()

    def test_provider_cancel_during_timeout_cleanup_propagates_cancelled(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        audio_payload = (
            b'\x1a\x45\xdf\xa3' + b'CLEANUP-RACE-AUDIO-SENTINEL' * 80
        )
        token = secrets.token_hex(16)
        csrf = 'synthetic-cancel-csrf'
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (self.main.digest(token), csrf, OWNER),
            )
        with self.paused_provider_cleanup(len(audio_payload) + 100) as state, \
                patch.object(
                    voice_api, '_PROVIDER_OVERALL_TIMEOUT_SECONDS', 0.2
                ), \
                patch.object(
                    voice_api, '_PROVIDER_CLEANUP_GRACE_SECONDS', 0.6
                ), \
                patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
            server = _TLSMockServer(
                self.ca_path,
                self.cert_path,
                self.key_path,
                lambda _request: _raw_response(b'{"text":"cancel race"}'),
            )
            try:
                with self.pinned_transport(server):
                    async def scenario():
                        headers = {
                            'Origin': self.main.ORIGIN,
                            'X-CSRF': csrf,
                            'X-Workspace-Id': DEFAULT,
                            'Cookie': f'__Host-wiki={token}',
                            'Content-Type': 'audio/webm',
                            'X-Voice-Consent': '1',
                            'X-Voice-Config': config,
                        }
                        transport = httpx.ASGITransport(app=self.app)
                        async with httpx.AsyncClient(
                            transport=transport,
                            base_url=self.main.ORIGIN,
                        ) as client:
                            request_task = asyncio.create_task(
                                client.post(
                                    f'/api/notes/{self.nid}/transcribe',
                                    content=audio_payload,
                                    headers=headers,
                                )
                            )
                            for _ in range(200):
                                if state['closed'].is_set():
                                    break
                                await asyncio.sleep(0.005)
                            self.assertTrue(state['closed'].is_set())
                            self.assertTrue(state['paused'].is_set())
                            self.assertFalse(request_task.done())
                            request_task.cancel()
                            with self.assertRaises(asyncio.CancelledError):
                                await request_task
                            self.assertEqual(
                                voice_api._ACTIVE_TRANSCRIPTIONS, 1
                            )
                            self.assertEqual(
                                len(state['captured']['audio']),
                                len(audio_payload),
                            )
                            self.assertGreater(
                                len(state['captured']['api_key']), 0
                            )
                            self.assertEqual(len(state['holders']), 1)
                            self.assertTrue(state['holders'][0]._closed)
                            self.assertEqual(state['holders'][0]._sockets, [])
                            for sock in state['holders'][0].tracked_sockets:
                                self.assertEqual(sock.fileno(), -1)
                            state['release'].set()
                            for _ in range(300):
                                if (
                                    voice_api._ACTIVE_TRANSCRIPTIONS == 0
                                    and not voice_api._DEFERRED_PROVIDER_TASKS
                                    and len(state['captured']['audio']) == 0
                                    and len(state['captured']['api_key']) == 0
                                ):
                                    break
                                await asyncio.sleep(0.01)
                            self.assertEqual(
                                voice_api._ACTIVE_TRANSCRIPTIONS, 0
                            )
                            self.assertFalse(voice_api._DEFERRED_PROVIDER_TASKS)
                            self.assertEqual(
                                len(state['captured']['audio']), 0
                            )
                            self.assertEqual(
                                len(state['captured']['api_key']), 0
                            )

                    asyncio.run(scenario())
            finally:
                state['release'].set()
                server.close()
        fast_server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: _raw_response(b'{"text":"after cancellation"}'),
        )
        try:
            with self.pinned_transport(fast_server), \
                    patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
                followup = self.transcribe(
                    self.owner_client, config, self.audio_payload()
                )
            self.assertEqual(followup.status_code, 200, followup.text)
            self.assertEqual(followup.json(), {'text': 'after cancellation'})
        finally:
            fast_server.close()

    def test_provider_slow_drip_overall_deadline_timeout_and_cleanup(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        audio = self.audio_payload()
        payload = json.dumps({'text': 'slow drip transcript'}).encode('utf-8')
        pieces = [payload[index:index + 4] for index in range(0, len(payload), 4)]
        framed = [
            f'{len(piece):x}\r\n'.encode('ascii') + piece + b'\r\n'
            for piece in pieces
        ]
        framed.append(b'0\r\n\r\n')
        header = (
            b'HTTP/1.1 200 OK\r\n'
            b'Content-Type: application/json\r\n'
            b'Transfer-Encoding: chunked\r\n\r\n'
        )
        response_parts = [(header, 0.0)] + [(part, 0.1) for part in framed]
        server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: response_parts,
        )
        original_holder = voice_api._SocketHolder
        original_scrub = voice_api.scrub_bytearray
        created_holders = []
        scrubbed_records = []

        class TrackingHolder(original_holder):
            def __init__(self):
                super().__init__()
                self.tracked_sockets = []
                created_holders.append(self)

            def add(self, sock):
                self.tracked_sockets.append(sock)
                return super().add(sock)

        def tracked_scrub(buffer):
            scrubbed_records.append((buffer, len(buffer)))
            return original_scrub(buffer)

        try:
            with patch.object(voice_api, '_PROVIDER_OVERALL_TIMEOUT_SECONDS', 0.3), \
                    patch.object(voice_api, '_SocketHolder', TrackingHolder), \
                    patch.object(voice_api, 'scrub_bytearray', tracked_scrub), \
                    patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
                with self.pinned_transport(server):
                    started = time.monotonic()
                    response = self.transcribe(self.owner_client, config, audio)
                    elapsed = time.monotonic() - started
            self.assertEqual(response.status_code, 504, response.text)
            self.assertEqual(response.json()['detail'], 'voice_timeout')
            self.assertNotIn(b'slow drip transcript', response.content)
            self.assertLess(elapsed, 0.65)
            self.assertEqual(voice_api._ACTIVE_TRANSCRIPTIONS, 0)
            self.assertEqual(len(created_holders), 1)
            self.assertTrue(created_holders[0]._closed)
            self.assertEqual(created_holders[0]._sockets, [])
            self.assertTrue(created_holders[0].tracked_sockets)
            for sock in created_holders[0].tracked_sockets:
                self.assertEqual(sock.fileno(), -1)
            self.assertTrue(scrubbed_records)
            self.assertTrue(all(len(buffer) == 0 for buffer, _size in scrubbed_records))
            self.assertTrue(
                any(size == len(audio) for _buffer, size in scrubbed_records)
            )
        finally:
            server.close()

        fast_server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _request: _raw_response(b'{"text":"after timeout"}'),
        )
        try:
            with self.pinned_transport(fast_server), \
                    patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
                followup = self.transcribe(self.owner_client, config, audio)
            self.assertEqual(followup.status_code, 200, followup.text)
            self.assertEqual(followup.json(), {'text': 'after timeout'})
        finally:
            fast_server.close()

    def test_provider_failures_response_validation_timeout_and_no_leaks(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        audio = self.audio_payload()
        secret = b'synthetic-secret-key-0123456789'

        cases = [
            (
                'redirect',
                lambda _req: _raw_response(
                    b'', status='302 Found', extra_headers=[('Location', 'https://evil.invalid/')]
                ),
                'voice_provider_failed',
            ),
            (
                'non200',
                lambda _req: _raw_response(b'{"text":"ignored"}', status='500 Internal Server Error'),
                'voice_provider_failed',
            ),
            (
                'compressed',
                lambda _req: _raw_response(
                    json.dumps({'text': 'ignored'}).encode(),
                    extra_headers=[('Content-Encoding', 'gzip')],
                ),
                'voice_response_invalid',
            ),
            (
                'invalid-json',
                lambda _req: _raw_response(b'{not json ' + secret),
                'voice_response_invalid',
            ),
            (
                'blank-text',
                lambda _req: _raw_response(b'{"text":"   "}'),
                'voice_response_invalid',
            ),
            (
                'nul-text',
                lambda _req: _raw_response(b'{"text":"bad\\u0000text"}'),
                'voice_response_invalid',
            ),
            (
                'oversize-response',
                lambda _req: _raw_response(b'{"text":"' + b'a' * (256 * 1024 + 10) + b'"}'),
                'voice_response_invalid',
            ),
            (
                'oversize-text',
                lambda _req: _raw_response(
                    json.dumps({'text': 'b' * (64 * 1024 + 10)}).encode()
                ),
                'voice_response_invalid',
            ),
            (
                'reflected-secret',
                lambda _req: _raw_response(
                    json.dumps({'text': 'echo ' + secret.decode('ascii')}).encode()
                ),
                'voice_response_invalid',
            ),
            (
                'reflected-endpoint',
                lambda _req: _raw_response(
                    json.dumps({'text': 'see https://speech.invalid/v1/audio/transcriptions'}).encode()
                ),
                'voice_response_invalid',
            ),
            (
                'lone-surrogate',
                lambda _req: _raw_response(b'{"text":"\\ud800"}'),
                'voice_response_invalid',
            ),
        ]
        logs = io.StringIO()
        handler = logging.StreamHandler(logs)
        root = logging.getLogger()
        root.addHandler(handler)
        old_level = root.level
        root.setLevel(logging.DEBUG)
        try:
            for name, responder, detail in cases:
                with self.subTest(case=name):
                    server = _TLSMockServer(
                        self.ca_path, self.cert_path, self.key_path, responder
                    )
                    try:
                        with self.pinned_transport(server):
                            response = self.transcribe(
                                self.owner_client, config, audio
                            )
                    finally:
                        server.close()
                    self.assertEqual(response.status_code, 502, (name, response.text))
                    self.assertEqual(response.json()['detail'], detail)
                    self.assertNotIn(secret, response.content)
                    self.assertNotIn(b'AUDIO-SECRET-SENTINEL', response.content)
                    self.assertNotIn('synthetic-secret-key', logs.getvalue())
                    self.assertNotIn('AUDIO-SECRET-SENTINEL', logs.getvalue())
                    self.assertNotIn('speech.invalid', response.text)
            with patch.object(voice_api, '_READ_TIMEOUT_SECONDS', 0.2):
                server = _TLSMockServer(
                    self.ca_path,
                    self.cert_path,
                    self.key_path,
                    lambda _req: (time.sleep(0.6), _raw_response(b'{"text":"late"}'))[1],
                )
                try:
                    with self.pinned_transport(server):
                        timed_out = self.transcribe(
                            self.owner_client, config, audio
                        )
                finally:
                    server.close()
            self.assertEqual(timed_out.status_code, 504)
            self.assertEqual(timed_out.json()['detail'], 'voice_timeout')
            self.assertNotIn(secret, timed_out.content)
            self.assertNotIn(b'AUDIO-SECRET-SENTINEL', timed_out.content)
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)

    def test_midflight_revocation_and_config_change_discard_result(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        for change in ('soft_delete_note', 'change_config'):
            with self.subTest(change=change):
                # Restore note/config state for each subcase.
                with self.db() as c:
                    c.execute('UPDATE notes SET deleted=false WHERE id=%s', (self.nid,))
                if change == 'change_config':
                    os.environ[MASTER_KEY_ENV] = self.key
                    self.save_voice()
                    config = self.preflight().json()['config_version']
                gate = threading.Event()
                server = _TLSMockServer(
                    self.ca_path,
                    self.cert_path,
                    self.key_path,
                    lambda _req, gate=gate: (
                        gate.wait(5),
                        _raw_response(b'{"text":"stale midflight result"}'),
                    )[1],
                )
                result = {}
                worker_client, _ = self.new_client(OWNER)

                def run():
                    try:
                        with self.pinned_transport(server):
                            result['response'] = self.transcribe(
                                worker_client, config, self.audio_payload()
                            )
                    except Exception as exc:
                        result['error'] = exc

                try:
                    thread = threading.Thread(target=run, daemon=True)
                    thread.start()
                    self.assertTrue(server.received.wait(5), server.error)
                    if change == 'soft_delete_note':
                        with self.db() as c:
                            c.execute('UPDATE notes SET deleted=true WHERE id=%s', (self.nid,))
                    else:
                        with self.db() as c:
                            c.execute(
                                'UPDATE voice_settings SET updated_at=now() WHERE workspace_id=%s',
                                (DEFAULT,),
                            )
                    gate.set()
                    thread.join(timeout=10)
                    self.assertFalse(thread.is_alive())
                    self.assertNotIn('error', result, result.get('error'))
                    response = result['response']
                    if change == 'soft_delete_note':
                        self.assertEqual(response.status_code, 404)
                    else:
                        self.assertEqual(response.status_code, 409)
                        self.assertEqual(response.json()['detail'], 'voice_config_changed')
                    self.assertNotIn(b'stale midflight result', response.content)
                finally:
                    gate.set()
                    server.close()

    def test_concurrent_admission_lock_probe_zero_policy_lock_and_busy_429(self):
        self.save_voice()
        config = self.preflight().json()['config_version']
        gate = threading.Event()
        server = _TLSMockServer(
            self.ca_path,
            self.cert_path,
            self.key_path,
            lambda _req: (
                gate.wait(5),
                _raw_response(b'{"text":"stalled then ok"}'),
            )[1],
        )
        result = {}
        worker_client, _ = self.new_client(OWNER)
        with patch.object(voice_api, 'MAX_CONCURRENT_TRANSCRIPTIONS', 1):
            def run_first():
                try:
                    with self.pinned_transport(server):
                        result['response'] = self.transcribe(
                            worker_client, config, self.audio_payload()
                        )
                except Exception as exc:
                    result['error'] = exc

            try:
                thread = threading.Thread(target=run_first, daemon=True)
                thread.start()
                self.assertTrue(server.received.wait(5), server.error)
                with self.db() as c:
                    acquired = c.execute(
                        'SELECT pg_try_advisory_xact_lock(%s) AS ok', (POLICY_LOCK,)
                    ).fetchone()['ok']
                    holders = c.execute(
                        "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' "
                        'AND objid=%s AND pid<>pg_backend_pid()',
                        (POLICY_LOCK,),
                    ).fetchone()['n']
                self.assertTrue(acquired)
                self.assertEqual(holders, 0)
                second = self.transcribe(
                    self.owner_client, config, self.audio_payload()
                )
                self.assertEqual(second.status_code, 429)
                self.assertEqual(second.json()['detail'], 'voice_busy')
                gate.set()
                thread.join(timeout=10)
                self.assertFalse(thread.is_alive())
                self.assertNotIn('error', result, result.get('error'))
                first = result['response']
                self.assertEqual(first.status_code, 200, first.text)
                self.assertEqual(first.json(), {'text': 'stalled then ok'})
            finally:
                gate.set()
                server.close()


if __name__ == '__main__':
    unittest.main()
