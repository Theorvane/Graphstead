"""Isolated PostgreSQL, in-memory S3 and loopback pinned-IP TLS tests for meetings.

Runs only against a disposable private Unix-socket PostgreSQL fixture, an
in-memory S3 object store, and a synthetic loopback TLS mock with synthetic
DNS. Zero Docker, zero live provider calls, zero external network, and zero
plaintext key echo or full-file audio buffering.
"""
from __future__ import annotations

import asyncio
import contextlib
import datetime
import hashlib
import http.client
import io
import json
import os
import pathlib
import secrets
import socket
import ssl
import struct
import tempfile
import threading
import time
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

import psycopg
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.fernet import Fernet
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from fastapi import HTTPException
from fastapi.testclient import TestClient
from psycopg import errors as pg_errors
from psycopg.errors import CheckViolation, ForeignKeyViolation

from app import access, meetings_api, store, voice_api, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.llm.local_custody import (
    MASTER_KEY_ENV,
    PREVIOUS_MASTER_KEY_ENV,
    EncryptedSecret,
    decrypt_secret,
    scrub_bytearray,
)
from app.llm.security import SecurityError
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


MESSAGE_ONE = 'synthetic meeting audio one'
MESSAGE_TWO = 'synthetic meeting audio two'


def _make_certificates(directory):
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Synthetic Meetings CA')])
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
        .sign(ca_key, hashes.SHA256())
    )
    server_key = ec.generate_private_key(ec.SECP256R1())
    server_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'api.deepgram.com')])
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
            x509.SubjectAlternativeName([x509.DNSName('api.deepgram.com')]),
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


def _http_response(
    body: bytes = b'',
    *,
    status: int = 200,
    reason: str = 'OK',
    content_type: str = 'application/json',
    extra_headers=(),
):
    head = (
        f'HTTP/1.1 {status} {reason}\r\n'
        f'Content-Type: {content_type}\r\n'
        f'Content-Length: {len(body)}\r\n'
        f'Connection: close\r\n'
        + ''.join(f'{name}: {value}\r\n' for name, value in extra_headers)
        + '\r\n'
    )
    return [head.encode('ascii'), body]


def _deepgram_payload(words, duration=10.0):
    return json.dumps({
        'metadata': {
            'duration': duration,
            'request_id': 'synthetic-request-id',
            'model_info': {'name': 'nova-3'},
        },
        'results': {
            'channels': [{
                'alternatives': [{
                    'transcript': ' '.join(word.get('word', '') for word in words),
                    'words': words,
                }],
            }],
        },
    }).encode('utf-8')


def _word(text, start, end, speaker=None):
    item = {'word': text, 'start': start, 'end': end}
    if speaker is not None:
        item['speaker'] = speaker
    return item


class _MemoryS3:
    def __init__(self):
        self.objects = {}
        self.versions = {}
        self.puts = []
        self.gets = []
        self.deletes = []

    def put_object(self, **kwargs):
        body = bytes(kwargs['Body'])
        self.objects[kwargs['Key']] = body
        self.puts.append(kwargs['Key'])
        version = str(uuid.uuid4())
        self.versions.setdefault(kwargs['Key'], {})[version] = body
        return {'VersionId': version}

    def get_object(self, **kwargs):
        key = kwargs['Key']
        self.gets.append(key)
        if key not in self.objects:
            raise RuntimeError('synthetic missing object')
        return {'Body': io.BytesIO(self.objects[key])}

    def delete_object(self, **kwargs):
        key = kwargs['Key']
        self.deletes.append(key)
        if 'VersionId' not in kwargs:
            marker = str(uuid.uuid4())
            self.versions.setdefault(key, {})[marker] = None
            self.objects.pop(key, None)
            return {'VersionId': marker, 'DeleteMarker': True}
        history = self.versions[key]
        del history[kwargs['VersionId']]
        if not history:
            del self.versions[key]
        latest = next(reversed(history.values()), None)
        if latest is None:
            self.objects.pop(key, None)
        else:
            self.objects[key] = latest
        return {'VersionId': kwargs['VersionId']}

    def list_object_versions(self, *, Bucket, Prefix, KeyMarker=None, VersionIdMarker=None):
        entries = [(key, version) for key in sorted(self.versions) if key.startswith(Prefix)
                   for version in reversed(self.versions[key])]
        if KeyMarker is not None:
            entries = entries[entries.index((KeyMarker, VersionIdMarker)) + 1:]
        page = {'IsTruncated': len(entries) > 2}
        for key, version in entries[:2]:
            group = 'DeleteMarkers' if self.versions[key][version] is None else 'Versions'
            page.setdefault(group, []).append({'Key': key, 'VersionId': version})
        if page['IsTruncated']:
            page['NextKeyMarker'], page['NextVersionIdMarker'] = entries[1]
        return page


class _TLSMockServer:
    def __init__(self, ca_path, cert_path, key_path, responder):
        self.ca_path = ca_path
        self._cert_path = cert_path
        self._key_path = key_path
        self._responder = responder
        self.request_received = threading.Event()
        self.requests = []
        self.request = None
        self.sni = None
        self.connections = 0
        self.error = None
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.listener.bind(('127.0.0.1', 0))
        self.listener.listen(4)
        self.listener.settimeout(5)
        self.port = self.listener.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        try:
            connection, _address = self.listener.accept()
            self.connections += 1
            connection.settimeout(10)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            # Unread TLS 1.3 tickets can turn intentional cancellation into a
            # TCP reset on Linux before the server observes the sent prefix.
            context.num_tickets = 0
            context.load_cert_chain(str(self._cert_path), str(self._key_path))
            context.set_servername_callback(
                lambda _sock, server_name, _ctx: setattr(self, 'sni', server_name)
            )
            tls = context.wrap_socket(connection, server_side=True)
            head = bytearray()
            while b'\r\n\r\n' not in head:
                chunk = tls.recv(65536)
                if not chunk:
                    break
                head.extend(chunk)
            header_bytes, _sep, rest = bytes(head).partition(b'\r\n\r\n')
            lines = header_bytes.decode('iso-8859-1').split('\r\n')
            headers = {}
            for line in lines[1:]:
                if ':' in line:
                    name, value = line.split(':', 1)
                    headers[name.lower()] = value.strip()
            length = int(headers.get('content-length', '0'))
            body = bytearray(rest)
            while len(body) < length:
                try:
                    chunk = tls.recv(min(65536, length - len(body)))
                except (ConnectionResetError, ssl.SSLEOFError):
                    # Preserve the exact bytes received before an aborted upload.
                    break
                if not chunk:
                    break
                body.extend(chunk)
            self.request = {
                'request_line': lines[0] if lines else '',
                'headers': headers,
                'body': bytes(body),
            }
            self.requests.append(self.request)
            self.request_received.set()
            parts = self._responder(self.request)
            if parts:
                for item in parts:
                    if isinstance(item, tuple):
                        part, delay = item
                    else:
                        part, delay = item, 0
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


@unittest.skipUnless(
    os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1',
    'isolated PostgreSQL fixture requires explicit opt-in',
)
class MeetingsAPISQL(fixture._KnowledgeDatabaseFixture):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.tls_dir_obj = tempfile.TemporaryDirectory(
            prefix='graphstead-meetings-tls-', dir='/tmp',
        )
        cls.addClassCleanup(cls.tls_dir_obj.cleanup)
        cls.tls_dir = pathlib.Path(cls.tls_dir_obj.name)
        cls.ca_path, cls.cert_path, cls.key_path = _make_certificates(cls.tls_dir)

    def setUp(self):
        super().setUp()
        _load_main()
        self.patches.enter_context(patch.object(_MAIN, 'db', self.db))
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        self.patches.enter_context(patch.object(meetings_api, 'db', self.db))
        self.patches.enter_context(patch.object(workspace_api, 'db', self.db))
        self.patches.enter_context(patch.object(voice_api, 'db', self.db))
        self.s3 = _MemoryS3()
        self.patches.enter_context(patch.object(meetings_api, 's3', lambda *a, **k: self.s3))
        self.master_key = Fernet.generate_key().decode('ascii')
        self.previous_key = os.environ.get(PREVIOUS_MASTER_KEY_ENV)
        self.previous_flag = os.environ.get('MEETING_RECORDING_ENABLED')
        self.patches.enter_context(
            patch.dict(os.environ, {
                MASTER_KEY_ENV: self.master_key,
                PREVIOUS_MASTER_KEY_ENV: '',
                'MEETING_RECORDING_ENABLED': '1',
            }, clear=False)
        )
        self.editor_id = '00000000-0000-0000-0000-000000000111'
        self.editor2_id = '00000000-0000-0000-0000-000000000112'
        self.viewer_id = '00000000-0000-0000-0000-000000000113'
        self.other_wid = '00000000-0000-0000-0000-000000000211'
        self.other_user_id = '00000000-0000-0000-0000-000000000212'
        self.other_nid = '00000000-0000-0000-0000-000000000311'
        self.collab_nid = '00000000-0000-0000-0000-000000000411'
        self.shared_nid = '00000000-0000-0000-0000-000000000511'
        with self.db() as c:
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s),(%s,%s),(%s,%s)',
                (
                    self.editor_id, 'synthetic-meeting-editor',
                    self.editor2_id, 'synthetic-meeting-editor-two',
                    self.viewer_id, 'synthetic-meeting-viewer',
                ),
            )
            c.execute(
                "INSERT INTO workspace_members(workspace_id,user_id,role) "
                "VALUES(%s,%s,'editor'),(%s,%s,'editor'),(%s,%s,'viewer')",
                (
                    DEFAULT, self.editor_id,
                    DEFAULT, self.editor2_id,
                    DEFAULT, self.viewer_id,
                ),
            )
            c.execute(
                'INSERT INTO workspaces(id,name) VALUES(%s,%s)',
                (self.other_wid, 'Other workspace'),
            )
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s)',
                (self.other_user_id, 'synthetic-meeting-other-owner'),
            )
            c.execute(
                "INSERT INTO workspace_members(workspace_id,user_id,role) "
                "VALUES(%s,%s,'owner')",
                (self.other_wid, self.other_user_id),
            )
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (self.other_nid, self.other_wid, 'Other Workspace Target', 'other body'),
            )
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (self.collab_nid, DEFAULT, 'Collaborative Target', 'collab body'),
            )
            c.execute(
                'INSERT INTO collaboration_documents('
                'note_id,workspace_id,epoch,seed_rev,checkpoint,checkpoint_hash,materialized_rev) '
                "VALUES(%s,%s,%s,1,%s,%s,1)",
                (self.collab_nid, DEFAULT, str(uuid.uuid4()), b'', 'synthetic'),
            )
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (self.shared_nid, self.other_wid, 'Cross Shared', 'shared body'),
            )
            c.execute(
                'INSERT INTO note_shares(note_id,user_id,role,created_by) '
                "VALUES(%s,%s,'editor',%s)",
                (self.shared_nid, self.editor_id, OWNER),
            )
        self.owner_client, _ = self.new_client(OWNER)
        self.editor_client, _ = self.new_client(self.editor_id)
        self.editor2_client, _ = self.new_client(self.editor2_id)
        self.viewer_client, _ = self.new_client(self.viewer_id)
        self.other_client, _ = self.new_client(self.other_user_id, wid=self.other_wid)

    def tearDown(self):
        try:
            super().tearDown()
        finally:
            if self.previous_key is None:
                os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
            else:
                os.environ[PREVIOUS_MASTER_KEY_ENV] = self.previous_key
            if self.previous_flag is None:
                os.environ.pop('MEETING_RECORDING_ENABLED', None)
            else:
                os.environ['MEETING_RECORDING_ENABLED'] = self.previous_flag

    @contextlib.contextmanager
    def flag(self, value):
        old = os.environ.get('MEETING_RECORDING_ENABLED')
        if value is None:
            os.environ.pop('MEETING_RECORDING_ENABLED', None)
        else:
            os.environ['MEETING_RECORDING_ENABLED'] = value
        try:
            yield
        finally:
            if old is None:
                os.environ.pop('MEETING_RECORDING_ENABLED', None)
            else:
                os.environ['MEETING_RECORDING_ENABLED'] = old

    def new_client(self, user_id, wid=DEFAULT, csrf='synthetic-csrf', *, raise_errors=True):
        token = secrets.token_hex(16)
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) "
                "VALUES(%s,%s,now()+interval '1 hour',%s)",
                (_MAIN.digest(token), csrf, user_id),
            )
        client = TestClient(_MAIN.app, base_url=_MAIN.ORIGIN, raise_server_exceptions=raise_errors)
        self.addCleanup(client.close)
        client.cookies.set('__Host-wiki', token)
        headers = {
            'Origin': _MAIN.ORIGIN,
            'X-CSRF': csrf,
            'X-Workspace-Id': wid,
        }
        client.headers.update(headers)
        return client, headers

    def enable_meetings(self, client=None, key='synthetic-deepgram-secret-key-0123456789'):
        client = client or self.owner_client
        response = client.put('/api/settings/meetings', json={
            'enabled': True,
            'api_key': key,
        })
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def settings_row(self, wid=DEFAULT):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM meeting_settings WHERE workspace_id=%s', (wid,),
            ).fetchone()

    def recording_row(self, rid):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM meeting_recordings WHERE id=%s', (rid,),
            ).fetchone()

    def part_rows(self, rid):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM meeting_parts WHERE recording_id=%s ORDER BY ordinal',
                (rid,),
            ).fetchall()

    def ledger_rows(self, object_key=None):
        with self.db() as c:
            if object_key is None:
                return c.execute(
                    'SELECT * FROM meeting_cleanup_ledger ORDER BY created_at, id',
                ).fetchall()
            return c.execute(
                'SELECT * FROM meeting_cleanup_ledger WHERE object_key=%s',
                (object_key,),
            ).fetchall()

    def insert_note(
        self, *, title='Synthetic Target', body='Synthetic body',
        restricted=False, grant_editor=True, workspace_id=DEFAULT, rev=1,
    ):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                '''INSERT INTO notes(id,workspace_id,title,body,rev,restricted)
                   VALUES(%s,%s,%s,%s,%s,%s)''',
                (nid, workspace_id, title, body, rev, restricted),
            )
            if restricted and grant_editor:
                c.execute(
                    '''INSERT INTO note_grants(note_id,subject_kind,subject_id)
                       VALUES(%s,'user',%s)''',
                    (nid, self.editor_id),
                )
        return nid

    def ready_recording(self, *, segments=None, labels=None, client=None, note_id=None):
        client = client or self.editor_client
        created = self.create_ok(client=client, nid=note_id)
        rid = created['id']
        if segments is None:
            segments = [
                {
                    'speaker_id': '0', 'start_ms': 194000, 'end_ms': 195000,
                    'text': '회의를 시작합니다.',
                },
                {
                    'speaker_id': '1', 'start_ms': 195000, 'end_ms': 196000,
                    'text': '네 알겠습니다.',
                },
            ]
        if labels is None:
            labels = {'0': '민지', '1': '준'}
        with self.db() as c:
            c.execute(
                '''UPDATE meeting_recordings SET
                     state='ready', wrapped_audio_key='',
                     wrapped_audio_key_id='', wrapped_audio_key_version=NULL,
                     segments=%s::jsonb, speaker_labels=%s::jsonb
                   WHERE id=%s''',
                (
                    json.dumps(segments, ensure_ascii=False),
                    json.dumps(labels, ensure_ascii=False),
                    rid,
                ),
            )
        return rid

    def adopt_preview(self, rid, body, *, client=None):
        return (client or self.editor_client).post(
            f'/api/meetings/{rid}/adopt/preview', json=body,
        )

    def adopt_commit(self, rid, body, *, client=None):
        return (client or self.editor_client).post(
            f'/api/meetings/{rid}/adopt', json=body,
        )

    def note_row(self, nid):
        with self.db() as c:
            return c.execute(
                'SELECT * FROM notes WHERE id=%s', (nid,),
            ).fetchone()

    def audio_part(self, marker=b'AUDIO', size=128, mime='webm', duration_ms=1000):
        prefix = {
            'webm': (bytes.fromhex('1a45dfa3 80 18538067 ff 1549a966 8b 4489 88')
                     + struct.pack('>d', duration_ms)),
            'ogg': b'OggS',
            'mp4': b'\x00\x00\x00\x18ftypmp42',
            'wav': b'RIFF\x24\x00\x00\x00WAVE',
        }[mime]
        data = bytearray(prefix)
        data.extend(marker)
        while len(data) < size:
            data.extend(bytes([len(data) % 251]))
        return bytes(data[:size])

    def create_recording(self, *, client=None, nid=None, fmt='webm', diarize=True, headers=None):
        client = client or self.editor_client
        body = {
            'format': fmt,
            'diarize': diarize,
            'participant_consent': True,
        }
        response = client.post(
            f'/api/notes/{nid or self.nid}/meetings',
            json=body,
            headers=headers or {},
        )
        return response

    def create_ok(self, **kwargs):
        response = self.create_recording(**kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def upload_part(self, rid, ordinal, body, client=None, extra=None):
        client = client or self.editor_client
        headers = {'Content-Type': 'application/octet-stream'}
        if extra:
            headers.update(extra)
        return client.put(
            f'/api/meetings/{rid}/parts/{ordinal}',
            content=body,
            headers=headers,
        )

    def finalize(self, rid, duration_ms=1000, client=None, extra=None):
        client = client or self.editor_client
        return client.post(
            f'/api/meetings/{rid}/finalize',
            json={'duration_ms': duration_ms},
            headers=extra or {},
        )

    def transcribe(self, rid, manifest, config_version, client=None, **changes):
        body = {
            'manifest_sha256': manifest,
            'config_version': config_version,
            'provider_consent': True,
        }
        body.update(changes)
        client = client or self.editor_client
        return client.post(f'/api/meetings/{rid}/transcribe', json=body)

    def sealed_recording(self, *, parts=None, duration_ms=1000, diarize=True, fmt='webm'):
        created = self.create_ok(diarize=diarize, fmt=fmt)
        rid = created['id']
        parts = parts or [self.audio_part(b'AUDIO-ONE', duration_ms=duration_ms), self.audio_part(b'AUDIO-TWO')]
        for ordinal, data in enumerate(parts):
            response = self.upload_part(rid, ordinal, data)
            self.assertEqual(response.status_code, 200, response.text)
        response = self.finalize(rid, duration_ms)
        self.assertEqual(response.status_code, 200, response.text)
        sealed = response.json()
        return sealed, parts

    def queued_recording(self, *, parts=None, duration_ms=1000, diarize=True, fmt='webm'):
        sealed, raw_parts = self.sealed_recording(
            parts=parts, duration_ms=duration_ms, diarize=diarize, fmt=fmt,
        )
        response = self.transcribe(
            sealed['id'], sealed['manifest_sha256'], sealed['config_version'],
        )
        self.assertEqual(response.status_code, 202, response.text)
        return response.json(), sealed, raw_parts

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

    def test_migration_40_fresh_upgrade_constraints_triggers_and_ledger_cascade(self):
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=40').fetchone()['n'],
                1,
            )
            for table in (
                'meeting_settings', 'meeting_recordings', 'meeting_parts',
                'meeting_cleanup_ledger',
            ):
                self.assertEqual(
                    c.execute('SELECT to_regclass(%s) AS t', (table,)).fetchone()['t'],
                    table,
                )
            for table in ('meeting_settings', 'meeting_recordings'):
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM pg_trigger WHERE tgname='access_changed' "
                        "AND tgrelid=%s::regclass",
                        (table,),
                    ).fetchone()['n'],
                    1,
                )
            # Settings defaults and strict CHECK constraints mirror migration 37.
            c.execute('INSERT INTO meeting_settings(workspace_id) VALUES(%s)', (DEFAULT,))
            row = c.execute('SELECT * FROM meeting_settings WHERE workspace_id=%s', (DEFAULT,)).fetchone()
            self.assertFalse(row['enabled'])
            self.assertEqual(row['provider'], 'deepgram_nova3_ko')
            self.assertEqual(row['language'], 'ko')
            self.assertEqual(int(row['config_version']), 1)
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        "UPDATE meeting_settings SET enabled=true WHERE workspace_id=%s",
                        (DEFAULT,),
                    )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''UPDATE meeting_settings SET api_key_present=true,
                             api_key_ciphertext='plaintext-key', api_key_version=1,
                             api_key_key_id='sha256:0123456789abcdef'
                           WHERE workspace_id=%s''',
                        (DEFAULT,),
                    )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        "UPDATE meeting_settings SET provider='other' WHERE workspace_id=%s",
                        (DEFAULT,),
                    )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        "UPDATE meeting_settings SET language='en' WHERE workspace_id=%s",
                        (DEFAULT,),
                    )
            with c.transaction():
                c.execute(
                    '''UPDATE meeting_settings SET enabled=true,
                         api_key_present=true, api_key_ciphertext='enc:v1:synthetic',
                         api_key_version=1, api_key_key_id='sha256:0123456789abcdef'
                       WHERE workspace_id=%s''',
                    (DEFAULT,),
                )
            c.execute('DELETE FROM meeting_settings WHERE workspace_id=%s', (DEFAULT,))

            # Recording/part bounds and composite note FK cascade.
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM pg_constraint "
                    "WHERE conrelid='meeting_recordings'::regclass AND contype='p'"
                ).fetchone()['n'],
                1,
            )
            note_id = str(uuid.uuid4())
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (note_id, DEFAULT, 'Cascade Target', 'body'),
            )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''INSERT INTO meeting_recordings(
                             workspace_id,id,note_id,creator_id,config_version,
                             consent_by,format,duration_ms,wrapped_audio_key,
                             wrapped_audio_key_id,wrapped_audio_key_version
                           ) VALUES(%s,%s,%s,%s,1,%s,'webm',7200001,'','',NULL)''',
                        (DEFAULT, str(uuid.uuid4()), note_id, OWNER, OWNER),
                    )
            with self.assertRaises(CheckViolation):
                with c.transaction():
                    c.execute(
                        '''INSERT INTO meeting_recordings(
                             workspace_id,id,note_id,creator_id,config_version,
                             consent_by,format,total_bytes,wrapped_audio_key,
                             wrapped_audio_key_id,wrapped_audio_key_version
                           ) VALUES(%s,%s,%s,%s,1,%s,'webm',41943041,'','',NULL)''',
                        (DEFAULT, str(uuid.uuid4()), note_id, OWNER, OWNER),
                    )
            recording_id = str(uuid.uuid4())
            with c.transaction():
                c.execute(
                    '''INSERT INTO meeting_recordings(
                         workspace_id,id,note_id,creator_id,config_version,
                         consent_by,format,wrapped_audio_key,
                         wrapped_audio_key_id,wrapped_audio_key_version
                       ) VALUES(%s,%s,%s,%s,1,%s,'webm','enc:v1:key',
                                'sha256:0123456789abcdef',1)''',
                    (DEFAULT, recording_id, note_id, OWNER, OWNER),
                )
                c.execute(
                    '''INSERT INTO meeting_parts(
                         workspace_id,recording_id,ordinal,object_key,bytes,sha256,
                         encryption_meta,cleanup_state,attached
                       ) VALUES(%s,%s,0,%s,4,%s,'{}'::jsonb,'active',true)''',
                    (DEFAULT, recording_id, 'meetings/tmp/part0', '0' * 64),
                )
            with self.assertRaises(ForeignKeyViolation):
                with c.transaction():
                    c.execute(
                        '''INSERT INTO meeting_parts(
                             workspace_id,recording_id,ordinal,object_key,bytes,sha256
                           ) VALUES(%s,%s,1,%s,4,%s)''',
                        (DEFAULT, str(uuid.uuid4()), 'meetings/tmp/bad', '1' * 64),
                    )
            # Deleting the recording/note cascades parts but not cleanup ledger.
            c.execute('DELETE FROM notes WHERE id=%s', (note_id,))
            self.assertIsNone(c.execute('SELECT 1 FROM meeting_recordings WHERE id=%s', (recording_id,)).fetchone())
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM meeting_parts WHERE recording_id=%s', (recording_id,)).fetchone()['n'],
                0,
            )
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM meeting_cleanup_ledger WHERE object_key='meetings/tmp/part0'").fetchone()['n'],
                1,
            )
            c.execute("DELETE FROM meeting_cleanup_ledger WHERE object_key='meetings/tmp/part0'")

        before = self.access_version()
        with self.db() as c:
            c.execute('INSERT INTO meeting_settings(workspace_id) VALUES(%s)', (DEFAULT,))
        after_insert = self.access_version()
        self.assertGreater(after_insert, before)
        with self.db() as c:
            c.execute(
                'UPDATE meeting_settings SET updated_at=now() WHERE workspace_id=%s',
                (DEFAULT,),
            )
        after_update = self.access_version()
        self.assertGreater(after_update, after_insert)
        with self.db() as c:
            c.execute('DELETE FROM meeting_settings WHERE workspace_id=%s', (DEFAULT,))
        self.assertGreater(self.access_version(), after_update)

        # Simulate an existing migration-39 database and upgrade idempotently.
        with self.db() as c:
            notes_before = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
            c.execute('DROP TABLE meeting_cleanup_ledger, meeting_parts, meeting_recordings, meeting_settings')
            c.execute('DELETE FROM schema_migrations WHERE version=40')
            self.assertIsNone(
                c.execute("SELECT to_regclass('meeting_settings') AS t").fetchone()['t']
            )
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=40').fetchone()['n'],
                1,
            )
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], notes_before)
            for table in (
                'meeting_settings', 'meeting_recordings', 'meeting_parts',
                'meeting_cleanup_ledger',
            ):
                self.assertEqual(
                    c.execute('SELECT to_regclass(%s) AS t', (table,)).fetchone()['t'],
                    table,
                )
        source = pathlib.Path(meetings_api.__file__).resolve().parent.joinpath('migrations.py').read_text()
        self.assertIn('SELECT pg_advisory_xact_lock(1737001);', source)

    def test_default_off_gate_zero_db_s3_dns_work(self):
        # Env flag off: meeting endpoints refuse before touching meeting DB or I/O.
        with self.flag(None), \
                patch.object(meetings_api, 'db', side_effect=AssertionError('meeting DB used')), \
                patch.object(meetings_api, 's3', side_effect=AssertionError('S3 used')), \
                patch.object(meetings_api, '_resolve_provider', side_effect=AssertionError('DNS used')):
            response = self.editor_client.get(f'/api/notes/{self.nid}/meetings/preflight')
            self.assertEqual(response.status_code, 404)
            self.assertEqual(response.json()['detail'], 'meetings_disabled')
            response = self.create_recording(client=self.editor_client)
            self.assertEqual(response.status_code, 404)
            rid = str(uuid.uuid4())
            part = self.upload_part(rid, 0, self.audio_part())
            self.assertEqual(part.status_code, 404)
            status = self.editor_client.get(f'/api/meetings/{rid}')
            self.assertEqual(status.status_code, 404)
            transcribe = self.editor_client.post(
                f'/api/meetings/{rid}/transcribe',
                json={'manifest_sha256': '0' * 64, 'config_version': 1, 'provider_consent': True},
            )
            self.assertEqual(transcribe.status_code, 404)
        # Settings GET still reports default OFF without creating a row.
        response = self.owner_client.get('/api/settings/meetings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {
            'enabled': False,
            'provider': 'deepgram_nova3_ko',
            'language': 'ko',
            'config_version': None,
            'api_key_present': False,
            'api_key_version': None,
            'api_key_readable': False,
            'needs_rotation': False,
        })
        self.assertIsNone(self.settings_row())

        # Env on but workspace setting off: no staging or provider work.
        with patch.object(meetings_api, 's3', side_effect=AssertionError('S3 used')), \
                patch.object(meetings_api, '_resolve_provider', side_effect=AssertionError('DNS used')):
            preflight = self.editor_client.get(f'/api/notes/{self.nid}/meetings/preflight')
            self.assertEqual(preflight.status_code, 200, preflight.text)
            body = preflight.json()
            self.assertFalse(body['enabled'])
            self.assertFalse(body['ready'])
            self.assertIsNone(body['config_version'])
            self.assertTrue(body['supports_diarization'])
            self.assertEqual(body['max_duration_ms'], 7200000)
            self.assertEqual(body['max_bytes'], 41943040)
            self.assertEqual(body['retention'], 'delete_on_commit')
            self.assertEqual(body['audio_expiry_hours'], 24)
            self.assertEqual(body['draft_expiry_days'], 7)
            self.assertEqual(body['recipient'], 'api.deepgram.com')
            self.assertEqual(body['provider'], 'deepgram_nova3_ko')
            create = self.create_recording()
            self.assertEqual(create.status_code, 409)
            self.assertEqual(create.json()['detail'], 'meetings_disabled')
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM meeting_recordings').fetchone()['n'], 0)

    def test_settings_owner_custody_separation_validation_rotation_and_clear(self):
        plaintext = 'synthetic-meeting-secret-key-0123456789'
        plaintext2 = 'synthetic-meeting-replacement-key-9876543210'
        # Owner-only and CSRF/Origin/session checks.
        for client in (self.editor_client, self.editor2_client, self.viewer_client):
            self.assertEqual(client.get('/api/settings/meetings').status_code, 403)
            self.assertEqual(
                client.put('/api/settings/meetings', json={'enabled': True, 'api_key': plaintext}).status_code,
                403,
            )
        unauthenticated = TestClient(_MAIN.app, base_url=_MAIN.ORIGIN)
        self.addCleanup(unauthenticated.close)
        self.assertEqual(unauthenticated.get('/api/settings/meetings').status_code, 401)
        self.assertEqual(
            self.owner_client.put(
                '/api/settings/meetings',
                json={'enabled': True, 'api_key': plaintext},
                headers={'Origin': 'https://other.invalid'},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.owner_client.put(
                '/api/settings/meetings',
                json={'enabled': True, 'api_key': plaintext},
                headers={'X-CSRF': 'wrong'},
            ).status_code,
            403,
        )
        self.assertIsNone(self.settings_row())

        # Invalid payloads never mutate or echo raw input.
        sentinel = 'echo-sentinel-secret'
        invalid_payloads = [
            b'', b'{', b'[]', b'null', b'"x"',
            b'{"enabled": true}',
            b'{"enabled": true, "api_key": "key", "extra": 1}',
            b'{"enabled": "true", "api_key": "key"}',
            b'{"enabled": true, "api_key": 5}',
            b'{"enabled": true, "api_key": ""}',
            b'{"enabled": true, "api_key": "has space"}',
            b'{"enabled": true, "api_key": "\\u00e9"}',
            b'{"enabled": true, "api_key": "' + sentinel.encode() + b'", "extra": 1}',
            b'{"enabled": true, "clear_api_key": true, "api_key": "secret"}',
            b'{"enabled": true, "api_key": "' + b'x' * 513 + b'"}',
        ]
        before = self.access_version()
        for raw in invalid_payloads:
            with self.subTest(raw=raw):
                response = self.owner_client.put(
                    '/api/settings/meetings',
                    content=raw,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(response.status_code, 400)
                self.assertNotIn(b'extra', response.content)
                self.assertNotIn(sentinel.encode(), response.content)
        self.assertIsNone(self.settings_row())
        self.assertEqual(self.access_version(), before)

        # Existing dictation row stays separate; meeting key never reuses it.
        voice_key = 'synthetic-dictation-secret-key'
        voice_response = self.owner_client.put('/api/settings/voice', json={
            'enabled': True,
            'base_url': 'https://speech.invalid',
            'model': 'whisper-1',
            'language': 'ko',
            'api_key': voice_key,
        })
        self.assertEqual(voice_response.status_code, 200, voice_response.text)
        with self.db() as c:
            voice_before = c.execute(
                'SELECT * FROM voice_settings WHERE workspace_id=%s', (DEFAULT,),
            ).fetchone()
        saved = self.enable_meetings(key=plaintext)
        self.assertTrue(saved['enabled'])
        self.assertEqual(saved['provider'], 'deepgram_nova3_ko')
        self.assertEqual(saved['language'], 'ko')
        self.assertEqual(saved['config_version'], 1)
        self.assertEqual(saved['api_key_version'], 1)
        self.assertTrue(saved['api_key_readable'])
        self.assertFalse(saved['needs_rotation'])
        serialized = json.dumps(saved)
        self.assertNotIn(plaintext, serialized)
        self.assertNotIn('api_key_ciphertext', serialized)
        self.assertNotIn('api_key_key_id', serialized)
        row = self.settings_row()
        self.assertTrue(row['api_key_ciphertext'].startswith('enc:v1:'))
        self.assertRegex(row['api_key_key_id'], r'^sha256:[0-9a-f]{16}$')
        self.assertTrue(row['api_key_present'])
        self.assertEqual(str(row['updated_by']), OWNER)
        self.assertNotIn(plaintext, json.dumps(dict(row), default=str))
        with self.db() as c:
            voice_after = c.execute(
                'SELECT * FROM voice_settings WHERE workspace_id=%s', (DEFAULT,),
            ).fetchone()
        self.assertEqual(dict(voice_after), dict(voice_before))
        self.assertNotEqual(row['api_key_ciphertext'], voice_after['api_key_ciphertext'])
        decrypted = decrypt_secret(EncryptedSecret(
            key_id=row['api_key_key_id'],
            version=row['api_key_version'],
            ciphertext=row['api_key_ciphertext'],
            updated_at=meetings_api._utc_iso(row['updated_at']),
        ))
        try:
            self.assertEqual(bytes(decrypted), plaintext.encode('utf-8'))
        finally:
            scrub_bytearray(decrypted)
        fetched = self.owner_client.get('/api/settings/meetings')
        self.assertEqual(fetched.status_code, 200)
        self.assertNotIn(plaintext, fetched.text)
        self.assertNotIn(row['api_key_ciphertext'], fetched.text)
        self.assertNotIn(row['api_key_key_id'], fetched.text)

        # Retained key increments config_version; replacement avoids old decrypt.
        retained = self.owner_client.put('/api/settings/meetings', json={'enabled': True})
        self.assertEqual(retained.status_code, 200, retained.text)
        self.assertEqual(retained.json()['config_version'], 2)
        self.assertEqual(retained.json()['api_key_version'], 1)
        self.assertEqual(self.settings_row()['api_key_ciphertext'], row['api_key_ciphertext'])
        with patch.object(meetings_api, 'decrypt_secret', side_effect=AssertionError('old decrypt used')):
            replaced = self.owner_client.put(
                '/api/settings/meetings',
                json={'enabled': True, 'api_key': plaintext2},
            )
        self.assertEqual(replaced.status_code, 200, replaced.text)
        self.assertEqual(replaced.json()['api_key_version'], 2)
        self.assertEqual(replaced.json()['config_version'], 3)
        self.assertNotIn(plaintext2, replaced.text)

        # Rotation with previous key marks needs_rotation then rotates on save.
        row_a = self.settings_row()
        key_a = os.environ[MASTER_KEY_ENV]
        key_b = Fernet.generate_key().decode('ascii')
        key_c = Fernet.generate_key().decode('ascii')
        os.environ[MASTER_KEY_ENV] = key_b
        os.environ[PREVIOUS_MASTER_KEY_ENV] = key_a
        probe = self.owner_client.get('/api/settings/meetings')
        self.assertTrue(probe.json()['api_key_readable'])
        self.assertTrue(probe.json()['needs_rotation'])
        self.assertEqual(dict(self.settings_row()), dict(row_a))
        rotated = self.owner_client.put('/api/settings/meetings', json={'enabled': True})
        self.assertEqual(rotated.status_code, 200, rotated.text)
        self.assertEqual(rotated.json()['api_key_version'], 3)
        self.assertFalse(rotated.json()['needs_rotation'])
        self.assertEqual(rotated.json()['config_version'], 4)
        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)

        # Missing custody fails closed with zero mutation; disable remains usable.
        os.environ[MASTER_KEY_ENV] = key_c
        before_missing = dict(self.settings_row())
        before_access = self.access_version()
        os.environ.pop(MASTER_KEY_ENV, None)
        probe_missing = self.owner_client.get('/api/settings/meetings')
        self.assertFalse(probe_missing.json()['api_key_readable'])
        blocked = self.owner_client.put('/api/settings/meetings', json={'enabled': True})
        self.assertEqual(blocked.status_code, 503)
        self.assertEqual(blocked.json()['detail'], 'llm_encryption_key_unavailable')
        self.assertEqual(dict(self.settings_row()), before_missing)
        self.assertEqual(self.access_version(), before_access)
        disabled = self.owner_client.put('/api/settings/meetings', json={'enabled': False})
        self.assertEqual(disabled.status_code, 200, disabled.text)
        self.assertFalse(disabled.json()['enabled'])
        self.assertTrue(disabled.json()['api_key_present'])
        cleared = self.owner_client.put(
            '/api/settings/meetings',
            json={'enabled': False, 'clear_api_key': True},
        )
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertEqual(cleared.json(), {
            'enabled': False,
            'provider': 'deepgram_nova3_ko',
            'language': 'ko',
            'config_version': 6,
            'api_key_present': False,
            'api_key_version': None,
            'api_key_readable': False,
            'needs_rotation': False,
        })
        cleared_row = self.settings_row()
        self.assertEqual(cleared_row['api_key_ciphertext'], '')
        self.assertIsNone(cleared_row['api_key_version'])
        self.assertEqual(cleared_row['api_key_key_id'], '')
        self.assertFalse(cleared_row['api_key_present'])

    def test_access_matrix_creator_workspace_collab_note_and_token_isolation(self):
        self.enable_meetings()
        preflight = self.editor_client.get(f'/api/notes/{self.nid}/meetings/preflight')
        self.assertEqual(preflight.status_code, 200, preflight.text)
        body = preflight.json()
        self.assertTrue(body['enabled'])
        self.assertTrue(body['ready'])
        self.assertEqual(body['config_version'], 1)
        self.assertEqual(body['limits'], {
            'max_bytes': 41943040,
            'max_duration_ms': 7200000,
            'part_max_bytes': 1048576,
            'max_parts': 8192,
        })

        content = self.audio_part()
        # Viewer, missing note, other workspace, collaborative note and cross-share.
        self.assertEqual(self.viewer_client.get(f'/api/notes/{self.nid}/meetings/preflight').status_code, 403)
        self.assertEqual(self.create_recording(client=self.viewer_client).status_code, 403)
        missing = str(uuid.uuid4())
        self.assertEqual(self.editor_client.get(f'/api/notes/{missing}/meetings/preflight').status_code, 404)
        self.assertEqual(self.editor_client.get(f'/api/notes/{self.other_nid}/meetings/preflight').status_code, 404)
        self.assertEqual(self.editor_client.get(f'/api/notes/{self.shared_nid}/meetings/preflight').status_code, 404)
        self.assertEqual(self.other_client.get(f'/api/notes/{self.nid}/meetings/preflight').status_code, 404)
        collab = self.editor_client.get(f'/api/notes/{self.collab_nid}/meetings/preflight')
        self.assertEqual(collab.status_code, 409)
        self.assertEqual(collab.json()['detail'], 'collaboration_required')
        self.assertEqual(self.create_recording(nid=self.collab_nid).status_code, 409)

        # Consent is required on create and validated strictly.
        missing_consent = self.editor_client.post(
            f'/api/notes/{self.nid}/meetings',
            json={'format': 'webm', 'diarize': True},
        )
        self.assertEqual(missing_consent.status_code, 403)
        self.assertEqual(missing_consent.json()['detail'], 'meeting_consent_required')
        false_consent = self.editor_client.post(
            f'/api/notes/{self.nid}/meetings',
            json={'format': 'webm', 'participant_consent': False},
        )
        self.assertEqual(false_consent.status_code, 403)
        bad_format = self.create_recording(fmt='flac')
        self.assertEqual(bad_format.status_code, 400)
        bad_diarize = self.editor_client.post(
            f'/api/notes/{self.nid}/meetings',
            json={'format': 'webm', 'diarize': 'yes', 'participant_consent': True},
        )
        self.assertEqual(bad_diarize.status_code, 400)
        self.assertEqual(self.create_recording(nid=self.shared_nid).status_code, 404)

        created = self.create_ok()
        rid = created['id']
        self.assertEqual(created['state'], 'uploading')
        self.assertEqual(created['diarize'], True)
        # Idempotency key returns the same recording and conflicts on changes.
        idem_headers = {'Idempotency-Key': 'synthetic-idem-1'}
        first = self.create_recording(headers=idem_headers)
        self.assertEqual(first.status_code, 200, first.text)
        second = self.create_recording(headers=idem_headers)
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(first.json()['id'], second.json()['id'])
        conflict = self.create_recording(headers=idem_headers, diarize=False)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json()['detail'], 'meeting_idempotency_conflict')

        # Creator-only: another same-workspace editor and the workspace owner fail.
        for client in (self.editor2_client, self.owner_client):
            self.assertEqual(client.get(f'/api/meetings/{rid}').status_code, 404)
            self.assertEqual(self.upload_part(rid, 0, content, client=client).status_code, 404)
            self.assertEqual(self.finalize(rid, 1000, client=client).status_code, 404)
            self.assertEqual(client.delete(f'/api/meetings/{rid}/audio').status_code, 404)
            self.assertEqual(client.delete(f'/api/meetings/{rid}').status_code, 404)
        self.assertEqual(self.other_client.get(f'/api/meetings/{rid}').status_code, 404)

        # Unauthenticated public/share token attempts cannot read staging.
        unauth = TestClient(_MAIN.app, base_url=_MAIN.ORIGIN)
        self.addCleanup(unauth.close)
        self.assertEqual(unauth.get(f'/api/meetings/{rid}').status_code, 401)
        self.assertEqual(unauth.get(f'/api/notes/{self.nid}/meetings/preflight').status_code, 401)

        # Direct MCP token principal cannot pass the meeting note authorization.
        token_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                '''INSERT INTO mcp_tokens(
                     id,label,token_hash,note_ids,scopes,expires,issuer_id,
                     workspace_id,scope_type
                   ) VALUES(%s,'synthetic',%s,ARRAY[%s::uuid],ARRAY['read','search'],
                            now()+interval '1 hour',%s,%s,'notes')''',
                (token_id, secrets.token_hex(32), self.nid, self.editor_id, DEFAULT),
            )
            token_scope = AccessScope(Principal(self.editor_id, DEFAULT, token_id))
            with self.assertRaises(HTTPException) as denied:
                meetings_api._authorize_note(c, token_scope, self.nid)
            self.assertEqual(denied.exception.status_code, 403)

        # Creator demotion, note deletion and later collaboration are rechecked live.
        self.upload_part(rid, 0, content)
        with self.db() as c:
            c.execute(
                "UPDATE workspace_members SET role='viewer' "
                "WHERE workspace_id=%s AND user_id=%s",
                (DEFAULT, self.editor_id),
            )
        demoted = self.editor_client.get(f'/api/meetings/{rid}')
        self.assertEqual(demoted.status_code, 403)
        with self.db() as c:
            c.execute(
                "UPDATE workspace_members SET role='editor' "
                "WHERE workspace_id=%s AND user_id=%s",
                (DEFAULT, self.editor_id),
            )
            c.execute(
                "UPDATE notes SET deleted=true WHERE id=%s", (self.nid,),
            )
        self.assertEqual(self.editor_client.get(f'/api/meetings/{rid}').status_code, 404)
        with self.db() as c:
            c.execute("UPDATE notes SET deleted=false WHERE id=%s", (self.nid,))
            c.execute(
                'INSERT INTO collaboration_documents('
                'note_id,workspace_id,epoch,seed_rev,checkpoint,checkpoint_hash,materialized_rev) '
                "VALUES(%s,%s,%s,1,%s,%s,1)",
                (self.nid, DEFAULT, str(uuid.uuid4()), b'', 'synthetic-collab'),
            )
        self.assertEqual(self.editor_client.get(f'/api/meetings/{rid}').status_code, 409)
        # A creator with an editor note share in another workspace still fails live equality.
        with self.db() as c:
            c.execute('DELETE FROM collaboration_documents WHERE note_id=%s', (self.nid,))

    def test_upload_ordering_caps_aead_tamper_conflict_and_finalize(self):
        self.enable_meetings()
        created = self.create_ok()
        rid = created['id']
        part0 = self.audio_part(b'PART-ZERO', size=300)
        part1 = self.audio_part(b'PART-ONE', size=256)
        part2 = self.audio_part(b'PART-TWO', size=128)

        # First part magic is validated.
        bad_prefix = self.upload_part(rid, 0, b'OggS' + b'x' * 32)
        self.assertEqual(bad_prefix.status_code, 415)
        self.assertEqual(bad_prefix.json()['detail'], 'meeting_format_invalid')

        # Part upload bound >1 MiB rejected.
        too_big = self.upload_part(rid, 0, b'\x1a\x45\xdf\xa3' + b'x' * (1024 * 1024))
        self.assertEqual(too_big.status_code, 413)
        self.assertEqual(too_big.json()['detail'], 'meeting_part_too_large')

        first = self.upload_part(rid, 0, part0)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json(), {
            'ordinal': 0,
            'bytes': len(part0),
            'sha256': __import__('hashlib').sha256(part0).hexdigest(),
            'acknowledged': True,
            'duplicate': False,
        })
        puts_after_first = len(self.s3.puts)
        duplicate = self.upload_part(rid, 0, part0)
        self.assertEqual(duplicate.status_code, 200, duplicate.text)
        self.assertTrue(duplicate.json()['duplicate'])
        self.assertEqual(len(self.s3.puts), puts_after_first)
        mismatch = self.upload_part(rid, 0, self.audio_part(b'DIFFERENT', size=300))
        self.assertEqual(mismatch.status_code, 409)
        self.assertEqual(mismatch.json()['detail'], 'meeting_part_conflict')

        gap = self.upload_part(rid, 2, part2)
        self.assertEqual(gap.status_code, 409, gap.text)
        self.assertEqual(len(self.s3.puts), puts_after_first)
        second = self.upload_part(rid, 1, part1)
        self.assertEqual(second.status_code, 200, second.text)

        self.assertEqual(self.upload_part(rid, 2, part2).status_code, 200)

        # Status exposes acknowledged part ranges and no raw keys/object paths.
        status = self.editor_client.get(f'/api/meetings/{rid}')
        self.assertEqual(status.status_code, 200, status.text)
        snapshot = status.json()
        self.assertEqual(snapshot['state'], 'uploading')
        self.assertEqual(snapshot['acknowledged_parts'], [0, 1, 2])
        self.assertEqual(snapshot['acknowledged_ranges'], [[0, 2]])
        self.assertIsNone(snapshot['transcript'])
        self.assertNotIn('wrapped_audio_key', status.text)
        self.assertNotIn('object_key', status.text)
        for part_row in self.part_rows(rid):
            self.assertNotIn(part_row['object_key'], status.text)

        # Duration cap rejections before verifying S3.
        too_long = self.finalize(rid, 7200001)
        self.assertEqual(too_long.status_code, 413)
        self.assertEqual(too_long.json()['detail'], 'meeting_duration_too_long')
        self.assertEqual(self.finalize(rid, 0).status_code, 400)
        self.assertEqual(self.finalize(rid, True).status_code, 400)
        self.assertEqual(self.finalize(rid, 1000, extra={'X-Meeting-Duration-Ms': 'bad'}).status_code, 400)
        self.assertEqual(self.finalize(rid, 1000, extra={'X-Meeting-Duration-Ms': '2000'}).status_code, 400)

        # Header duration is accepted when body is empty.
        final = self.finalize(rid, 1000)
        self.assertEqual(final.status_code, 200, final.text)
        sealed = final.json()
        self.assertEqual(sealed['state'], 'sealed')
        self.assertEqual(sealed['total_bytes'], len(part0) + len(part1) + len(part2))
        self.assertEqual(sealed['duration_ms'], 1000)
        self.assertEqual(len(sealed['manifest_sha256']), 64)
        self.assertEqual(sealed['revision'], 2)
        idempotent = self.finalize(rid, 1000)
        self.assertEqual(idempotent.status_code, 200, idempotent.text)
        self.assertEqual(idempotent.json()['manifest_sha256'], sealed['manifest_sha256'])
        self.assertEqual(idempotent.json()['revision'], sealed['revision'])

        # AEAD AAD binding and tamper detection during finalize.
        created2 = self.create_ok()
        rid2 = created2['id']
        self.assertEqual(self.upload_part(rid2, 0, part0).status_code, 200)
        self.assertEqual(self.upload_part(rid2, 1, part1).status_code, 200)
        rows2 = self.part_rows(rid2)
        key0 = rows2[0]['object_key']
        key1 = rows2[1]['object_key']
        # Swap ciphertexts across ordinals: each ciphertext was bound to its ordinal.
        self.s3.objects[key0], self.s3.objects[key1] = self.s3.objects[key1], self.s3.objects[key0]
        tampered = self.finalize(rid2, 1000)
        self.assertEqual(tampered.status_code, 409, tampered.text)
        self.assertEqual(tampered.json()['detail'], 'meeting_integrity_failed')
        # Restore and flip a ciphertext byte.
        self.s3.objects[key0], self.s3.objects[key1] = self.s3.objects[key1], self.s3.objects[key0]
        flipped = bytearray(self.s3.objects[key0])
        flipped[-1] ^= 0x01
        self.s3.objects[key0] = bytes(flipped)
        tampered = self.finalize(rid2, 1000)
        self.assertEqual(tampered.status_code, 409, tampered.text)
        self.assertEqual(tampered.json()['detail'], 'meeting_integrity_failed')
        # Distinct AAD domain values.
        self.assertNotEqual(
            meetings_api._part_aad(DEFAULT, rid, 0),
            meetings_api._part_aad(DEFAULT, rid, 1),
        )
        self.assertNotEqual(
            meetings_api._part_aad(DEFAULT, rid, 0),
            meetings_api._part_aad(self.other_wid, rid, 0),
        )

        # Aggregate 40 MiB cap rejection.
        created3 = self.create_ok()
        rid3 = created3['id']
        with self.db() as c:
            for ordinal in range(1, 41):
                c.execute(
                    '''INSERT INTO meeting_parts(
                         workspace_id,recording_id,ordinal,object_key,bytes,sha256,
                         encryption_meta,cleanup_state,attached
                       ) VALUES(%s,%s,%s,%s,1048576,%s,'{}'::jsonb,'active',false)''',
                    (
                        DEFAULT, rid3, ordinal,
                        f'meetings/synthetic/cap-{ordinal}', 'a' * 64,
                    ),
                )
        over = self.upload_part(rid3, 0, part0)
        self.assertEqual(over.status_code, 413, over.text)
        self.assertEqual(over.json()['detail'], 'meeting_too_large')
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM meeting_parts WHERE recording_id=%s', (rid3,),
                ).fetchone()['n'],
                40,
            )

    def test_pinned_deepgram_streaming_memory_bound_diarization_and_delete_on_commit(self):
        self.enable_meetings()
        self.assertEqual(meetings_api.PROVIDER_TARGET_DIARIZED, '/v1/listen?model=nova-3&language=ko&diarize_model=v2')
        self.assertEqual(meetings_api.PROVIDER_TARGET_PLAIN, '/v1/listen?model=nova-3&language=ko')
        parts = []
        for index in range(5):
            payload = bytearray(self.audio_part(size=32, duration_ms=5000))
            payload.extend(f'CHUNK-{index}-'.encode('ascii'))
            repeat = (300 * 1024 - len(payload)) // 16
            payload.extend(b'SYNTHETIC-AUDIO!' * repeat)
            parts.append(bytes(payload[:300 * 1024]))
        sealed, raw_parts = self.sealed_recording(parts=parts, duration_ms=5000, diarize=True)
        rid = sealed['id']
        self.assertEqual(sealed['total_bytes'], sum(len(p) for p in raw_parts))
        transcribe = self.transcribe(rid, sealed['manifest_sha256'], sealed['config_version'])
        self.assertEqual(transcribe.status_code, 202, transcribe.text)
        self.assertEqual(transcribe.json()['state'], 'queued')
        queued_row = self.recording_row(rid)
        self.assertEqual(queued_row['state'], 'queued')
        self.assertEqual(str(queued_row['send_consent_by']), self.editor_id)
        self.assertEqual(str(queued_row['send_consent_manifest_sha256']), sealed['manifest_sha256'])
        self.assertEqual(int(queued_row['send_consent_config_version']), sealed['config_version'])

        body = _deepgram_payload([
            _word('안녕하세요', 0.0, 0.4, 0),
            _word('회의를', 0.4, 0.8, 0),
            _word('시작합니다', 0.8, 1.2, 0),
            # Overlapping second speaker starts before first turn ends.
            _word('네', 1.0, 1.3, 1),
            _word('알겠습니다', 1.3, 1.8, 1),
            # Pause >1500ms splits even with the same speaker.
            _word('다음', 3.5, 3.9, 0),
            _word('안건입니다', 3.9, 4.3, 0),
        ], duration=5.0)
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: _http_response(body),
        )
        get_sizes = []
        decrypt_sizes = []
        active_gets = []
        active_decrypts = []
        max_active_gets = [0]
        max_active_decrypts = [0]
        orig_get = meetings_api._s3_get_bounded
        orig_aes = meetings_api.AESGCM

        def spy_get(client, key, max_bytes):
            active_gets.append(key)
            max_active_gets[0] = max(max_active_gets[0], len(active_gets))
            try:
                data = orig_get(client, key, max_bytes)
                get_sizes.append(len(data))
                return data
            finally:
                active_gets.pop()

        class SpyAESGCM:
            def __init__(self, key):
                self.inner = orig_aes(key)

            def encrypt(self, nonce, data, aad):
                return self.inner.encrypt(nonce, data, aad)

            def decrypt(self, nonce, data, aad):
                decrypt_sizes.append(len(data))
                active_decrypts.append(len(data))
                max_active_decrypts[0] = max(max_active_decrypts[0], len(active_decrypts))
                try:
                    return self.inner.decrypt(nonce, data, aad)
                finally:
                    active_decrypts.pop()

        try:
            with self.pinned_transport(server) as (connections, getaddrinfo), \
                    patch.object(meetings_api, '_s3_get_bounded', side_effect=spy_get), \
                    patch.object(meetings_api, 'AESGCM', side_effect=SpyAESGCM):
                handled = meetings_api.meeting_worker_tick()
            self.assertTrue(handled)
        finally:
            server.close()
        self.assertEqual(server.error, None)
        self.assertEqual(server.sni, 'api.deepgram.com')
        self.assertEqual(connections, [('93.184.216.34', 443)])
        getaddrinfo.assert_called_once_with(
            'api.deepgram.com', 443, type=socket.SOCK_STREAM,
        )
        self.assertEqual(server.connections, 1)
        request = server.request
        self.assertEqual(
            request['request_line'],
            'POST /v1/listen?model=nova-3&language=ko&diarize_model=v2 HTTP/1.1',
        )
        self.assertEqual(request['headers']['host'], 'api.deepgram.com')
        self.assertEqual(
            request['headers']['authorization'],
            'Token synthetic-deepgram-secret-key-0123456789',
        )
        self.assertEqual(request['headers']['content-type'], 'audio/webm')
        self.assertEqual(request['headers']['accept-encoding'], 'identity')
        self.assertEqual(request['headers']['content-length'], str(sealed['total_bytes']))
        self.assertEqual(request['body'], b''.join(raw_parts))
        self.assertNotIn(self.nid.encode('ascii'), request['body'])
        self.assertNotIn(b'synthetic-deepgram-secret-key', request['body'])
        # Every part was fetched/decrypted one at a time and never full-file.
        self.assertEqual(len(get_sizes), len(parts))
        self.assertEqual(max_active_gets[0], 1)
        self.assertTrue(all(size <= meetings_api.MAX_PART_BYTES + 28 for size in get_sizes))
        self.assertEqual(len(decrypt_sizes), len(parts))
        self.assertEqual(max_active_decrypts[0], 1)
        self.assertTrue(all(size <= meetings_api.MAX_PART_BYTES for size in decrypt_sizes))
        self.assertGreater(sealed['total_bytes'], meetings_api.MAX_PART_BYTES)

        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'ready')
        self.assertEqual(row['wrapped_audio_key'], '')
        self.assertEqual(row['wrapped_audio_key_id'], '')
        self.assertIsNone(row['wrapped_audio_key_version'])
        self.assertIsNone(row['claim_token'])
        self.assertIsNone(row['lease_until'])
        self.assertIsNone(row['error_code'])
        self.assertEqual(row['segments'], [
            {
                'speaker_id': '0',
                'start_ms': 0,
                'end_ms': 1200,
                'text': '안녕하세요 회의를 시작합니다',
            },
            {
                'speaker_id': '1',
                'start_ms': 1000,
                'end_ms': 1800,
                'text': '네 알겠습니다',
            },
            {
                'speaker_id': '0',
                'start_ms': 3500,
                'end_ms': 4300,
                'text': '다음 안건입니다',
            },
        ])
        self.assertEqual(row['speaker_labels'], {'0': 'Speaker 1', '1': 'Speaker 2'})
        # Raw provider response metadata is discarded, not stored or returned.
        self.assertNotIn('synthetic-request-id', json.dumps(dict(row), default=str))
        for part_row in self.part_rows(rid):
            self.assertEqual(part_row['cleanup_state'], 'pending_delete')
        ledger = self.ledger_rows()
        self.assertEqual(len(ledger), len(parts))
        self.assertTrue(all(item['reason'] == 'commit' and item['deleted_at'] is None for item in ledger))
        status = self.editor_client.get(f'/api/meetings/{rid}')
        self.assertEqual(status.status_code, 200)
        snapshot = status.json()
        self.assertEqual(snapshot['state'], 'ready')
        self.assertEqual(snapshot['transcript']['segments'], row['segments'])
        self.assertEqual(snapshot['transcript']['speaker_labels'], {'0': 'Speaker 1', '1': 'Speaker 2'})
        self.assertEqual(snapshot['acknowledged_parts'], [])

        # Revision-checked safe label rename with zero raw HTML.
        revision = int(row['revision'])
        renamed = self.editor_client.patch(
            f'/api/meetings/{rid}/labels',
            json={'revision': revision, 'labels': {'0': '민지'}},
        )
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.json()['workspace_id'], str(DEFAULT))
        self.assertEqual(renamed.json()['note_id'], str(self.nid))
        self.assertEqual(renamed.json()['revision'], revision + 1)
        self.assertEqual(renamed.json()['speaker_labels'], {'0': '민지', '1': 'Speaker 2'})
        stale = self.editor_client.patch(
            f'/api/meetings/{rid}/labels',
            json={'revision': revision, 'labels': {'0': 'Other'}},
        )
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()['detail'], 'meeting_revision_conflict')
        for bad_labels in (
            {'0': '<script>alert(1)</script>'},
            {'0': 'bad\nline'},
            {'99': 'Unknown Speaker'},
            {'0': ''},
            {'bad id': 'Name'},
        ):
            bad = self.editor_client.patch(
                f'/api/meetings/{rid}/labels',
                json={'revision': revision + 1, 'labels': bad_labels},
            )
            self.assertEqual(bad.status_code, 400, bad_labels)
            self.assertEqual(bad.json()['detail'], 'meeting_label_invalid')
        self.assertNotIn('<script>', json.dumps(dict(self.recording_row(rid)), default=str))

        # Sweeper confirms S3 deletion and marks ledger/parts deleted.
        result = meetings_api.sweep_meetings()
        self.assertEqual(result['ledger_deleted'], len(parts))
        self.assertEqual(self.s3.objects, {})
        self.assertEqual(self.s3.versions, {})
        self.assertTrue(all(item['deleted_at'] is not None for item in self.ledger_rows()))
        self.assertTrue(all(part['cleanup_state'] == 'deleted' for part in self.part_rows(rid)))

    def test_diarize_false_fixed_plain_target_and_normalizer_limits(self):
        self.enable_meetings()
        sealed, _parts = self.sealed_recording(duration_ms=3000, diarize=False)
        response = self.transcribe(sealed['id'], sealed['manifest_sha256'], sealed['config_version'])
        self.assertEqual(response.status_code, 202, response.text)
        body = _deepgram_payload([
            _word('플레인', 0.0, 0.5),
            _word('전사', 0.5, 1.0),
        ], duration=3.0)
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: _http_response(body),
        )
        try:
            with self.pinned_transport(server):
                self.assertTrue(meetings_api.meeting_worker_tick())
        finally:
            server.close()
        self.assertEqual(
            server.request['request_line'],
            'POST /v1/listen?model=nova-3&language=ko HTTP/1.1',
        )
        row = self.recording_row(sealed['id'])
        self.assertEqual(row['state'], 'ready')
        self.assertFalse(row['diarize'])
        self.assertEqual(row['segments'], [{
            'speaker_id': '0',
            'start_ms': 0,
            'end_ms': 1000,
            'text': '플레인 전사',
        }])
        self.assertEqual(row['speaker_labels'], {'0': 'Speaker 1'})

        # Direct normalization validation: missing speaker rejected when diarizing.
        with self.assertRaises(meetings_api._ProviderFailed):
            meetings_api._normalize_deepgram(
                json.loads(body), 3000, True,
            )
        # Overlap allowed, non-finite/out-of-duration/malformed rejected.
        overlapping = json.loads(_deepgram_payload([
            _word('one', 0.0, 0.8, 0),
            _word('two', 0.2, 0.6, 1),
        ], duration=2.0))
        turns, labels = meetings_api._normalize_deepgram(overlapping, 2000, True)
        self.assertEqual(len(turns), 2)
        self.assertTrue(turns[0]['start_ms'] < turns[1]['start_ms'] < turns[0]['end_ms'])
        self.assertEqual(labels, {'0': 'Speaker 1', '1': 'Speaker 2'})
        malformed_cases = [
            {'results': {'channels': []}},
            {'results': {'channels': [{'alternatives': []}]}},
            {'results': {'channels': [{'alternatives': [{'words': 'nope'}]}]}},
            {'results': {'channels': [{'alternatives': [{'words': [
                {'word': 'x', 'start': float('nan'), 'end': 1.0, 'speaker': 0},
            ]}]}]}},
            {'results': {'channels': [{'alternatives': [{'words': [
                _word('x', 0.0, 5.0, 0),
            ]}]}]}},
            {'results': {'channels': [{'alternatives': [{'words': [
                _word('x', 0.5, 0.4, 0),
            ]}]}]}},
            {'results': {'channels': [{'alternatives': [{'words': [
                _word('x', 0.0, 0.5, -1),
            ]}]}]}},
            {'results': {'channels': [{'alternatives': [{'words': [
                _word('x', 0.5, 0.5, 0),
            ]}]}]}},
        ]
        for payload in malformed_cases:
            with self.subTest(payload=payload), self.assertRaises(meetings_api._ProviderFailed):
                meetings_api._normalize_deepgram(payload, 1000, True)
        # Excessive turn count and text size are bounded.
        many_words = [
            _word('x', index * 0.002, index * 0.002 + 0.001, index % 2)
            for index in range(10002)
        ]
        with self.assertRaises(meetings_api._ProviderFailed):
            meetings_api._normalize_deepgram(
                json.loads(_deepgram_payload(many_words, duration=30.0)), 30000, True,
            )
        huge_words = [
            _word('가' * 1000, 0.0, 0.5, 0) for _ in range(600)
        ]
        with self.assertRaises(meetings_api._ProviderFailed):
            meetings_api._normalize_deepgram(
                json.loads(_deepgram_payload(huge_words, duration=1.0)), 1000, True,
            )

    def test_pinned_dns_mixed_peer_and_redirect_rejection(self):
        self.enable_meetings()
        queued, _sealed, parts = self.queued_recording()
        rid = queued['id']

        # Mixed public + loopback DNS is rejected before any socket opens.
        public = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 443))
        loopback = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))
        private = (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.0.0.8', 443))
        for mixed in ([public, loopback], [public, private], [loopback]):
            with patch.object(socket, 'getaddrinfo', return_value=mixed) as getaddrinfo, \
                    patch.object(socket, 'socket', side_effect=AssertionError('socket opened')):
                self.assertTrue(meetings_api.meeting_worker_tick())
            getaddrinfo.assert_called_once_with(
                'api.deepgram.com', 443, type=socket.SOCK_STREAM,
            )
            row = self.recording_row(rid)
            self.assertEqual(row['state'], 'queued')
            self.assertEqual(row['error_code'], 'endpoint_blocked')
            self.assertIsNotNone(row['wrapped_audio_key'])
            self.assertIsNone(row['claim_token'])
            self.assertGreater(row['next_try'], datetime.datetime.now(datetime.timezone.utc))
            self.assertTrue(all(part['cleanup_state'] == 'active' for part in self.part_rows(rid)))
            # Make due again for the next subcase.
            with self.db() as c:
                c.execute(
                    "UPDATE meeting_recordings SET next_try=now()-interval '1 second' WHERE id=%s",
                    (rid,),
                )
        self.assertEqual(len(self.ledger_rows()), 0)
        with self.db() as c:
            c.execute(
                "UPDATE meeting_recordings SET next_try=now()+interval '1 hour' WHERE id=%s",
                (rid,),
            )

        # Peer IP mismatch is rejected before TLS/send and purges audio.
        queued_peer, _sealed_peer, peer_parts = self.queued_recording()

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

        with patch.object(socket, 'getaddrinfo', return_value=[public]), \
                patch.object(socket, 'socket', return_value=MismatchSocket()):
            self.assertTrue(meetings_api.meeting_worker_tick())
        row = self.recording_row(queued_peer['id'])
        self.assertEqual(row['state'], 'failed')
        self.assertEqual(row['error_code'], 'endpoint_blocked')
        self.assertEqual(row['wrapped_audio_key'], '')
        self.assertEqual(len(self.ledger_rows()), len(peer_parts))

        # Redirect response is definitively rejected and purges audio.
        queued_redirect, _sealed_redirect, redirect_parts = self.queued_recording()
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: _http_response(
                b'', status=302, reason='Found',
                extra_headers=[('Location', 'https://evil.invalid/steal')],
            ),
        )
        try:
            with self.pinned_transport(server):
                self.assertTrue(meetings_api.meeting_worker_tick())
        finally:
            server.close()
        row = self.recording_row(queued_redirect['id'])
        self.assertEqual(row['state'], 'failed')
        self.assertEqual(row['error_code'], 'provider_redirect')
        self.assertEqual(row['wrapped_audio_key'], '')
        self.assertIsNone(row['claim_token'])
        redirect_parts_db = self.part_rows(queued_redirect['id'])
        self.assertTrue(all(part['cleanup_state'] == 'pending_delete' for part in redirect_parts_db))
        ledger = [item for item in self.ledger_rows() if item['reason'] == 'failed']
        self.assertEqual(len(ledger), len(peer_parts) + len(redirect_parts))
        self.assertNotIn(queued['id'], {str(row['id']) for row in [self.recording_row(queued['id'])] if row['state'] == 'failed'})

    def test_malformed_oversize_and_uncertain_post_send_outcome_unknown(self):
        self.enable_meetings()
        # Malformed JSON response -> terminal failed + purge.
        queued, sealed, parts = self.queued_recording()
        rid = queued['id']
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: _http_response(b'{not-json'),
        )
        try:
            with self.pinned_transport(server):
                self.assertTrue(meetings_api.meeting_worker_tick())
        finally:
            server.close()
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'failed')
        self.assertEqual(row['error_code'], 'response_invalid')
        self.assertEqual(row['wrapped_audio_key'], '')
        self.assertEqual(len(self.ledger_rows()), len(parts))

        # Oversize >8 MiB response is bounded and rejected.
        queued, _sealed, parts = self.queued_recording()
        rid = queued['id']
        oversize_body = b'{"x":"' + b'x' * (meetings_api.MAX_PROVIDER_RESPONSE_BYTES + 16) + b'"}'
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: _http_response(oversize_body),
        )
        try:
            with self.pinned_transport(server):
                self.assertTrue(meetings_api.meeting_worker_tick())
        finally:
            server.close()
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'failed')
        self.assertEqual(row['error_code'], 'response_invalid')
        self.assertEqual(row['wrapped_audio_key'], '')

        # Uncertain delivery after the sending marker -> outcome_unknown, zero auto-retry.
        queued, sealed, parts = self.queued_recording()
        rid = queued['id']
        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path,
            lambda _request: [],
        )
        try:
            with self.pinned_transport(server):
                self.assertTrue(meetings_api.meeting_worker_tick())
        finally:
            server.close()
        self.assertEqual(server.connections, 1)
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'outcome_unknown')
        self.assertEqual(row['error_code'], 'delivery_unknown')
        self.assertIsNotNone(row['sending_started_at'])
        self.assertIsNotNone(row['wrapped_audio_key'])
        self.assertIsNone(row['claim_token'])
        self.assertEqual(int(row['attempts']), 1)
        self.assertTrue(all(part['cleanup_state'] == 'active' for part in self.part_rows(rid)))
        # No automatic resend on subsequent due ticks.
        with self.db() as c:
            c.execute(
                "UPDATE meeting_recordings SET next_try=now()-interval '5 minutes' WHERE id=%s",
                (rid,),
            )
        for _ in range(2):
            meetings_api.meeting_worker_tick()
        unchanged = self.recording_row(rid)
        self.assertEqual(unchanged['state'], 'outcome_unknown')
        self.assertEqual(int(unchanged['attempts']), 1)
        self.assertEqual(server.connections, 1)
        part_keys = {part['object_key'] for part in self.part_rows(rid)}
        self.assertEqual(
            [row for row in self.ledger_rows() if row['object_key'] in part_keys],
            [],
        )

        # Explicit user retry requires the retry flag and rebinds consent/marker.
        no_retry = self.transcribe(rid, sealed['manifest_sha256'], sealed['config_version'])
        self.assertEqual(no_retry.status_code, 409)
        self.assertEqual(no_retry.json()['detail'], 'meeting_retry_confirmation_required')
        retried = self.transcribe(
            rid, sealed['manifest_sha256'], sealed['config_version'],
            retry_uncertain=True,
        )
        self.assertEqual(retried.status_code, 202, retried.text)
        self.assertEqual(retried.json()['state'], 'queued')
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'queued')
        self.assertIsNone(row['sending_started_at'])
        self.assertEqual(int(row['attempts']), 0)

    def test_stalled_send_does_not_block_delete_or_policy_readers(self):
        self.enable_meetings()
        queued, _, _ = self.queued_recording()
        rid = queued['id']
        entered, release = threading.Event(), threading.Event()
        original = http.client.HTTPSConnection.send
        server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: [])

        def stalled(conn, data):
            if isinstance(data, memoryview):
                entered.set()
                release.wait(5)
            return original(conn, data)

        sender = threading.Thread(target=meetings_api.meeting_worker_tick)
        responses = []
        deleter = threading.Thread(target=lambda: responses.append(
            self.editor_client.delete(f'/api/meetings/{rid}/audio'),
        ))
        with self.pinned_transport(server), patch.object(http.client.HTTPSConnection, 'send', stalled):
            try:
                sender.start()
                self.assertTrue(entered.wait(3))
                with self.db() as c:
                    self.assertIsNotNone(c.execute(
                        'SELECT 1 FROM meeting_recordings WHERE id=%s FOR UPDATE SKIP LOCKED', (rid,),
                    ).fetchone())
                deleter.start()
                deleter.join(2)
                self.assertFalse(deleter.is_alive())
                self.assertEqual(responses[0].status_code, 200)
                with self.db() as c:
                    self.assertTrue(c.execute(
                        'SELECT pg_try_advisory_xact_lock_shared(%s) AS acquired', (POLICY_LOCK,),
                    ).fetchone()['acquired'])
                self.assertTrue(server.request_received.wait(1), f'no EOF after delete: {server.error!r}')
                self.assertEqual(int(server.request['headers']['content-length']), queued['total_bytes'])
                self.assertEqual(server.request['body'], b'')
                self.assertTrue(sender.is_alive())
            finally:
                release.set()
                sender.join(5)
                if deleter.ident:
                    deleter.join(5)
                server.close()
        self.assertFalse(sender.is_alive())
        self.assertEqual(self.recording_row(rid)['state'], 'cancelled')

    def test_owner_clear_after_tls_sends_no_request_headers(self):
        self.enable_meetings()
        queued, _, _ = self.queued_recording()
        original = meetings_api._PinnedConnection.open
        server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: [])
        observed = []

        def clear_after_open(connection, deadline, abort):
            conn = original(connection, deadline, abort)
            observed.append(self.recording_row(queued['id'])['sending_started_at'])
            observed.append(self.owner_client.put(
                '/api/settings/meetings', json={'enabled': False, 'clear_api_key': True},
            ).status_code)
            return conn

        try:
            with self.pinned_transport(server), patch.object(
                    meetings_api._PinnedConnection, 'open', clear_after_open):
                meetings_api.meeting_worker_tick()
        finally:
            server.close()
        self.assertEqual(observed, [None, 200])
        self.assertEqual(server.request, {'request_line': '', 'headers': {}, 'body': b''})
        row = self.recording_row(queued['id'])
        self.assertEqual(row['state'], 'cancelled')
        self.assertIsNone(row['sending_started_at'])

    def test_measured_duration_allows_last_word_beyond_client_estimate(self):
        self.enable_meetings()
        wav = struct.pack('<4sI8sIHHIIHH4sI', b'RIFF', 8036, b'WAVEfmt ',
                          16, 1, 1, 4000, 4000, 1, 8, b'data', 8000) + bytes(8000)
        queued, sealed, _ = self.queued_recording(parts=[wav], duration_ms=1900, fmt='wav')
        self.assertEqual(sealed['duration_ms'], 2000)
        body = _deepgram_payload([_word('last', 1.7, 1.95, 0)], duration=2.0)
        server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: _http_response(body))
        try:
            with self.pinned_transport(server):
                meetings_api.meeting_worker_tick()
        finally:
            server.close()
        row = self.recording_row(queued['id'])
        self.assertEqual(row['state'], 'ready')
        self.assertEqual(row['segments'][0]['end_ms'], 1950)

    def test_unrelated_settings_change_rechecks_and_continues_transfer(self):
        self.enable_meetings()
        queued, _, parts = self.queued_recording()
        original = meetings_api._sender_live
        versions = []

        def change_other_workspace(recording, **kwargs):
            result = original(recording, **kwargs)
            if not versions:
                with self.db() as c:
                    c.execute('INSERT INTO meeting_settings(workspace_id) VALUES(%s)', (self.other_wid,))
            versions.append(result)
            return result

        body = _deepgram_payload([_word('word', 0, 0.5, 0)])
        server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: _http_response(body))
        try:
            with self.pinned_transport(server), patch.object(
                    meetings_api, '_sender_live', change_other_workspace):
                meetings_api.meeting_worker_tick()
        finally:
            server.close()
        self.assertGreater(len(versions), len(parts))
        self.assertGreater(versions[1], versions[0])
        self.assertEqual(server.request['body'], b''.join(parts))
        self.assertEqual(server.connections, 1)
        self.assertEqual(self.recording_row(queued['id'])['state'], 'ready')

    def test_delete_during_object_read_fences_first_and_later_parts(self):
        self.enable_meetings()
        for index in (0, 1):
            queued, _, parts = self.queued_recording()
            rid = queued['id']
            key = self.part_rows(rid)[index]['object_key']
            original = self.s3.get_object
            responses = []

            def read(**kwargs):
                result = original(**kwargs)
                if kwargs['Key'] == key:
                    responses.append(self.editor_client.delete(f'/api/meetings/{rid}/audio'))
                return result

            server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: [])
            try:
                with self.pinned_transport(server), patch.object(self.s3, 'get_object', read):
                    meetings_api.meeting_worker_tick()
            finally:
                server.close()
            self.assertEqual([r.status_code for r in responses], [200])
            self.assertEqual(self.recording_row(rid)['state'], 'cancelled')
            self.assertIsNone(server.error)
            self.assertEqual(int(server.request['headers']['content-length']), sum(map(len, parts)))
            self.assertEqual(server.request['body'], b''.join(parts[:index]))

    def test_live_sender_checks_expiry_permission_and_settings_after_read(self):
        self.enable_meetings()
        for change, state in [
            ("UPDATE meeting_recordings SET expires_at=now() WHERE state='processing'", 'expired'),
            ("UPDATE workspace_members SET role='viewer' WHERE role='editor'", 'cancelled'),
            ("UPDATE meeting_settings SET enabled=false", 'cancelled'),
        ]:
            queued, _, _ = self.queued_recording()
            original = self.s3.get_object

            def read(**kwargs):
                result = original(**kwargs)
                with self.db() as c:
                    c.execute(change)
                return result

            server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: [])
            try:
                with self.pinned_transport(server), patch.object(self.s3, 'get_object', read):
                    meetings_api.meeting_worker_tick()
            finally:
                server.close()
            self.assertEqual(server.request['body'], b'')
            self.assertEqual(self.recording_row(queued['id'])['state'], state)
            with self.db() as c:
                c.execute("UPDATE workspace_members SET role='editor' WHERE user_id=%s", (self.editor_id,))

    def test_cleanup_runs_disabled_and_with_due_claims(self):
        self.enable_meetings()
        due, _, _ = self.queued_recording()
        for enabled in ('0', '1'):
            rid = self.create_ok()['id']
            self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
            key = self.part_rows(rid)[0]['object_key']
            with self.db() as c:
                c.execute("UPDATE meeting_recordings SET expires_at=now() WHERE id=%s", (rid,))
            with self.flag(enabled), patch.object(meetings_api, '_process_claimed') as process:
                self.assertTrue(meetings_api.meeting_worker_tick())
                self.assertEqual(process.call_count, int(enabled))
            self.assertEqual(self.recording_row(rid)['wrapped_audio_key'], '')
            self.assertNotIn(key, self.s3.objects)
            self.assertEqual(int(self.recording_row(due['id'])['attempts']), int(enabled))

    def test_parent_cascade_creates_cleanup_intent(self):
        self.enable_meetings()
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,rev) VALUES(%s,%s,%s,%s,1)',
                (nid, DEFAULT, 'Cascade Target', 'body'),
            )
        rid = self.create_ok(nid=nid)['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
        key = self.part_rows(rid)[0]['object_key']
        self.assertFalse(self.ledger_rows())
        with self.db() as c:
            c.execute('DELETE FROM notes WHERE id=%s', (nid,))
        self.assertFalse(self.part_rows(rid))
        self.assertIsNone(self.ledger_rows(key)[0]['deleted_at'])
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertNotIn(key, self.s3.objects)

    def test_delete_now_purges_paginated_versions_and_markers_only_for_exact_key(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
        key = self.part_rows(rid)[0]['object_key']
        encrypted = self.s3.objects[key]
        for _ in range(2):
            self.s3.delete_object(Bucket='wiki', Key=key)
            self.s3.put_object(Bucket='wiki', Key=key, Body=encrypted)
        self.s3.delete_object(Bucket='wiki', Key=key)
        self.assertEqual(len(self.s3.versions[key]), 6)
        for other in (key + '.other', 'notes/kept.md'):
            self.s3.put_object(Bucket='wiki', Key=other, Body=b'keep')
        self.assertEqual(self.editor_client.delete(f'/api/meetings/{rid}/audio').status_code, 200)
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertEqual(set(self.s3.versions), {key + '.other', 'notes/kept.md'})
        self.assertEqual(self.s3.objects, {key + '.other': b'keep', 'notes/kept.md': b'keep'})
        self.assertIsNotNone(self.ledger_rows(key)[0]['deleted_at'])

    def test_cleanup_requires_verified_empty_version_listing(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
        key = self.part_rows(rid)[0]['object_key']
        self.assertEqual(self.editor_client.delete(f'/api/meetings/{rid}/audio').status_code, 200)
        with patch.object(self.s3, 'delete_object', return_value={}):
            self.assertEqual(meetings_api.sweep_meetings()['ledger_failed'], 1)
        self.assertIsNone(self.ledger_rows(key)[0]['deleted_at'])
        self.assertIn(key, self.s3.versions)
        with self.db() as c:
            c.execute('UPDATE meeting_cleanup_ledger SET next_try=now() WHERE object_key=%s', (key,))
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertFalse(self.s3.versions)

    def test_interrupted_timeout_preserves_reconciliation_on_delete_expiry_and_cascade(self):
        self.enable_meetings()
        client, _ = self.new_client(self.editor_id, raise_errors=False)
        for cleanup in ('delete', 'expiry', 'cascade'):
            with self.subTest(cleanup=cleanup):
                rid = self.create_ok()['id']
                with patch.object(self.s3, 'put_object', side_effect=TimeoutError) as put, \
                        patch.object(meetings_api, 'db', side_effect=ConnectionError):
                    response = self.upload_part(rid, 0, self.audio_part(), client=client)
                self.assertEqual(response.status_code, 500)
                key = put.call_args.kwargs['Key']
                self.assertFalse(self.part_rows(rid)[0]['attached'])
                self.assertFalse(self.ledger_rows(key))
                if cleanup == 'delete':
                    self.assertEqual(self.editor_client.delete(f'/api/meetings/{rid}/audio').status_code, 200)
                elif cleanup == 'expiry':
                    with self.db() as c:
                        c.execute('UPDATE meeting_recordings SET expires_at=now() WHERE id=%s', (rid,))
                else:
                    with self.db() as c:
                        c.execute('DELETE FROM meeting_recordings WHERE id=%s', (rid,))
                self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 0)
                item = self.ledger_rows(key)[0]
                self.assertIsNone(item['deleted_at'])
                self.assertTrue(meetings_api._future(item['reconcile_until']))
                self.s3.put_object(**put.call_args.kwargs)
                self.assertIn(key, self.s3.versions)
                self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 0)
                self.assertFalse(self.s3.objects)
                self.assertFalse(self.s3.versions)
                self.assertIsNone(self.ledger_rows(key)[0]['deleted_at'])
                with self.db() as c:
                    c.execute('UPDATE meeting_cleanup_ledger SET next_try=now(),reconcile_until=now() '
                              'WHERE object_key=%s', (key,))
                self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
                self.assertIsNotNone(self.ledger_rows(key)[0]['deleted_at'])

    def test_uncertain_put_reconciles_even_without_uploader_callback(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        with patch.object(self.s3, 'put_object', side_effect=TimeoutError) as put:
            self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 502)
        key = put.call_args.kwargs['Key']
        self.assertFalse(self.part_rows(rid))
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 0)
        self.assertEqual(self.s3.deletes, [])  # never create a marker for an absent key
        item = self.ledger_rows(key)[0]
        self.assertIsNone(item['deleted_at'])
        self.assertTrue(meetings_api._future(item['reconcile_until']))
        self.s3.put_object(**put.call_args.kwargs)
        self.assertEqual(self.editor_client.delete(f'/api/meetings/{rid}/audio').status_code, 200)
        with self.db() as c:
            c.execute('UPDATE meeting_cleanup_ledger SET reconcile_until=now(),next_try=now() '
                      'WHERE object_key=%s', (key,))
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertNotIn(key, self.s3.objects)
        self.assertIsNotNone(self.ledger_rows(key)[0]['deleted_at'])

    def test_sql_expiry_progresses_while_storage_delete_stalls_disabled(self):
        self.enable_meetings()
        first, second = self.create_ok()['id'], self.create_ok()['id']
        for rid in (first, second):
            self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
        self.assertEqual(self.editor_client.delete(f'/api/meetings/{first}/audio').status_code, 200)
        entered, release = threading.Event(), threading.Event()
        original = self.s3.delete_object

        def delayed(**kwargs):
            entered.set()
            release.wait(5)
            return original(**kwargs)

        thread = threading.Thread(target=meetings_api.delete_meeting_objects)
        with self.flag('0'), patch.object(self.s3, 'delete_object', delayed):
            try:
                thread.start()
                self.assertTrue(entered.wait(3))
                with self.db() as c:
                    c.execute('UPDATE meeting_recordings SET expires_at=now() WHERE id=%s', (second,))
                self.assertEqual(meetings_api.expire_meetings()['expired_audio'], 1)
                self.assertEqual(self.recording_row(second)['wrapped_audio_key'], '')
                self.assertTrue(thread.is_alive())
            finally:
                release.set()
                thread.join(5)
        self.assertEqual(meetings_api.delete_meeting_objects()['ledger_deleted'], 1)
        self.assertFalse(self.s3.objects)
        self.assertFalse(self.s3.versions)

    def test_confirmed_late_put_reopens_provisional_cleanup(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        original = self.s3.put_object
        completed = []

        def put(**kwargs):
            response = self.editor_client.delete(f'/api/meetings/{rid}/audio')
            meetings_api.sweep_meetings()
            completed.append((response.status_code, self.ledger_rows()[0]['deleted_at']))
            return original(**kwargs)

        with patch.object(self.s3, 'put_object', put):
            self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 409)
        self.assertEqual(completed[0][0], 200)
        self.assertIsNone(completed[0][1])
        self.assertTrue(self.s3.objects)
        self.assertIsNone(self.ledger_rows()[0]['deleted_at'])
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertFalse(self.s3.objects)
        self.assertFalse(self.s3.versions)

    def test_stale_cleanup_completion_cannot_close_reopened_intent(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part()).status_code, 200)
        key = self.s3.puts[0]
        self.assertEqual(self.editor_client.delete(f'/api/meetings/{rid}/audio').status_code, 200)
        original = self.s3.delete_object

        def delete(**kwargs):
            original(**kwargs)
            self.s3.put_object(Bucket='wiki', Key=key, Body=b'late object')
            meetings_api._drop_unattached_part(DEFAULT, rid, 0, key, enqueue_ledger=True)

        with patch.object(self.s3, 'delete_object', delete):
            self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 0)
        self.assertIsNone(self.ledger_rows(key)[0]['deleted_at'])
        self.assertEqual(meetings_api.sweep_meetings()['ledger_deleted'], 1)
        self.assertFalse(self.s3.objects)
        self.assertFalse(self.s3.versions)

    def test_cancel_upload_after_reservation_preserves_plaintext_until_worker_exit(self):
        self.enable_meetings()
        rid = self.create_ok()['id']
        body = self.audio_part()
        reserved, release = threading.Event(), threading.Event()
        original = meetings_api.decrypt_secret
        endpoint = next(route.endpoint for route in _MAIN.app.routes
                        if getattr(route, 'name', '') == 'upload_meeting_part')

        def decrypt(*args):
            reserved.set()
            if not release.wait(5):
                raise TimeoutError
            return original(*args)

        async def stream():
            yield body

        async def cancel():
            request = SimpleNamespace(headers={}, stream=stream)
            scope = AccessScope(Principal(self.editor_id, DEFAULT))
            task = asyncio.create_task(endpoint(rid, '0', request, {'scope': scope}))
            try:
                self.assertTrue(await asyncio.to_thread(reserved.wait, 5))
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            finally:
                release.set()

        with patch.object(meetings_api, 'decrypt_secret', decrypt):
            asyncio.run(cancel())  # drains the executor
        self.assertEqual(len(self.s3.objects[self.s3.puts[0]]), len(body) + 28)
        self.assertTrue(self.upload_part(rid, 0, body).json()['duplicate'])
        self.assertEqual(self.finalize(rid).status_code, 200)

    def test_chrome_streaming_webm_duration(self):
        # Chrome 159 fake-device capture through the second complete SimpleBlock.
        prefix = bytes.fromhex(
            '1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102'
            '1853806701ffffffffffffff1549a966992ad7b1830f42404d80864368726f6d65'
            '5741864368726f6d651654ae6bbfaebdd7810173c5879fc48fbc0c237c83810286'
            '86415f4f50555363a2934f707573486561640101000080bb0000000000e18db584'
            '473b80009f8101626481201f43b67501ffffffffffffff'
        )
        blocks = bytes.fromhex('e78100 a38c81000080fb03fffefffefffe a38c81003c80fb03fffefffefffe')

        def measure(data):
            return meetings_api._media_duration_ms(
                'webm', (data[i:i + 3] for i in range(0, len(data), 3)), len(data),
            )

        self.assertEqual(measure(prefix + blocks), 120)
        custom = prefix.replace(bytes.fromhex('0f4240'), bytes.fromhex('1e8480'))
        self.assertEqual(measure(custom + blocks), 180)
        # A full-size stream is consumed one bounded chunk at a time.
        size = 40 * 1024 * 1024
        padding = size - len(prefix) - len(blocks) - 5
        head = prefix + blocks + b'\xec' + (0x10000000 | padding).to_bytes(4)
        def chunks():
            yield head
            for start in range(0, padding, 65536):
                yield bytes(min(65536, padding - start))
        self.assertEqual(meetings_api._media_duration_ms('webm', chunks(), size), 120)
        group = bytes.fromhex('e78164 a091 a18c81fff600fb03fffefffefffe 9b813c')
        self.assertEqual(measure(prefix + group), 150)
        self.assertEqual(measure(prefix + blocks + prefix[-12:] + group), 150)
        for invalid in (
            b'garbage', prefix, prefix + blocks[:-1], prefix + group[:-2],
            prefix + blocks + b'\x00', prefix + group.replace(b'\x64', b'\x01'),
            prefix + bytes.fromhex('e788ffffffffffffffff') + blocks[3:],
            prefix.replace(b'webm', b'fake') + blocks,
            prefix + bytes.fromhex('e78100 a3ff'), prefix + blocks + bytes.fromhex('a080'),
            prefix + blocks[:-2], self.audio_part(duration_ms=0),
        ):
            with self.assertRaises(ValueError):
                measure(invalid)
        self.enable_meetings()
        for ticks, expected in ((7199940, 200), (7199941, 413)):
            data = prefix + bytes.fromhex('e784') + struct.pack('>I', ticks) + blocks[3:17]
            draft = self.create_ok()
            rid = draft['id']
            self.assertEqual(draft['workspace_id'], str(DEFAULT))
            self.assertIsNone(draft['manifest_sha256'])
            self.assertEqual(self.upload_part(rid, 0, data).status_code, 200)
            self.assertIsNone(self.editor_client.get(f'/api/meetings/{rid}').json()['manifest_sha256'])
            result = self.finalize(rid, duration_ms=1)
            self.assertEqual(result.status_code, expected)
            if expected == 200:
                self.assertEqual(result.json()['duration_ms'], 7200000)

    def test_duration_probes_cross_part_headers_and_fail_closed(self):
        self.enable_meetings()
        def box(name, payload):
            return struct.pack('>I4s', 8 + len(payload), name) + payload

        def page(seq, flags, granule, payload):
            return struct.pack('<4sBBQIIIBB', b'OggS', 0, flags, granule, 1, seq,
                               0, 1, len(payload)) + payload

        for seconds in (7200, 7201):
            mvhd = bytes(12) + struct.pack('>II', 1000, seconds * 1000)
            samples = seconds * 4000
            media = {
                'mp4': box(b'ftyp', b'mp42') + box(b'mdat', bytes(20)) + box(b'moov', box(b'mvhd', mvhd)),
                'ogg': page(0, 2, 0, b'OpusHead' + bytes(11)) + page(1, 4, seconds * 48000, b'x'),
                'webm': self.audio_part(size=18) + struct.pack('>d', seconds * 1000),
                'wav': struct.pack('<4sI8sIHHIIHH4sI', b'RIFF', samples + 36, b'WAVEfmt ',
                                   16, 1, 1, 4000, 4000, 1, 8, b'data', samples),
            }
            for fmt, header in media.items():
                with self.subTest(fmt=fmt, seconds=seconds):
                    rid = self.create_ok(fmt=fmt)['id']
                    self.assertEqual(self.upload_part(rid, 0, header[:13]).status_code, 200)
                    self.assertEqual(self.upload_part(rid, 1, header[13:]).status_code, 200)
                    if fmt == 'wav':
                        for index, offset in enumerate(range(0, samples, 1048576), 2):
                            block = bytes(min(1048576, samples - offset))
                            self.assertEqual(self.upload_part(rid, index, block).status_code, 200)
                    response = self.finalize(rid, 7200000)
                    self.assertEqual(response.status_code, 200 if seconds == 7200 else 413, response.text)
                    if seconds > 7200:
                        self.assertEqual(self.recording_row(rid)['state'], 'uploading')
        rid = self.create_ok()['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part(size=12)).status_code, 200)
        self.assertEqual(self.finalize(rid).status_code, 415)

    def test_expired_lease_and_downgraded_creator_cannot_send(self):
        self.enable_meetings()
        queued, _, _ = self.queued_recording()
        rid = queued['id']
        claim = meetings_api._claim_meeting_job()
        self.assertNotIn('parts', claim)
        claim = claim['recording']
        context, status = meetings_api._worker_preflight(DEFAULT, rid, claim['claim_token'])
        self.assertEqual(status, 'ok')
        with self.db() as c:
            c.execute('UPDATE meeting_recordings SET lease_until=now() WHERE id=%s', (rid,))
        self.assertFalse(meetings_api._mark_sending_and_verify(context)[0])
        self.assertIsNone(self.recording_row(rid)['sending_started_at'])
        with self.db() as c:
            self.assertFalse(meetings_api._renew_claim(c, claim))
            c.execute("UPDATE workspace_members SET role='viewer' WHERE user_id=%s", (self.editor_id,))
        replacement = meetings_api._claim_meeting_job()
        with patch.object(meetings_api, '_resolve_provider') as resolver:
            meetings_api._process_claimed(replacement)
            resolver.assert_not_called()
        self.assertEqual(self.recording_row(rid)['state'], 'cancelled')
        self.assertFalse(self.recording_row(rid)['wrapped_audio_key'])
        self.assertEqual(len(self.ledger_rows()), 2)

    def test_heartbeat_aborts_when_lease_lost(self):
        self.enable_meetings()
        queued, _, _ = self.queued_recording()
        claim = meetings_api._claim_meeting_job()['recording']
        context, _ = meetings_api._worker_preflight(DEFAULT, queued['id'], claim['claim_token'])
        self.assertTrue(meetings_api._mark_sending_and_verify(context)[0])
        with self.db() as c:
            c.execute('UPDATE meeting_recordings SET lease_until=now() WHERE id=%s', (queued['id'],))
        abort = threading.Event()
        meetings_api._heartbeat_loop(
            claim, threading.Event(), abort, meetings_api._SocketHolder(), 0, threading.Event(),
        )
        self.assertTrue(abort.is_set())
        self.assertFalse(meetings_api._future(self.recording_row(queued['id'])['lease_until']))

    def test_short_response_preserves_audio_without_resend(self):
        self.enable_meetings()
        body = _deepgram_payload([_word('test', 0, 0.5, 0)])
        for head, data in [
            (_http_response(body + bytes(100))[0], body),
            (b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n',
             b'%x\r\n' % len(body) + body + b'\r\n0\r\n'),
        ]:
            queued, _, _ = self.queued_recording()
            server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path, lambda _: [head, data])
            try:
                with self.pinned_transport(server):
                    self.assertTrue(meetings_api.meeting_worker_tick())
                    self.assertFalse(meetings_api.meeting_worker_tick())
            finally:
                server.close()
            row = self.recording_row(queued['id'])
            self.assertEqual(row['state'], 'outcome_unknown')
            self.assertTrue(row['wrapped_audio_key'])
            self.assertEqual(row['attempts'], 1)

    def test_slow_headers_do_not_block_indexing_or_extend_deadline(self):
        self.enable_meetings()
        queued, _, _ = self.queued_recording()
        server = _TLSMockServer(self.ca_path, self.cert_path, self.key_path,
                                lambda _: [(b'x', 0.04)] * 50)
        worker = fixture.worker
        thread = threading.Thread(target=meetings_api.meeting_worker_tick)
        try:
            with self.pinned_transport(server), patch.object(meetings_api, 'PROVIDER_TIMEOUT_SECONDS', 0.5), \
                    patch.object(worker, '_has_external_candidate', return_value=False), \
                    patch.object(worker, '_local_tick', return_value=True) as local:
                thread.start()
                self.assertTrue(server.request_received.wait(3))
                self.assertTrue(worker.tick())
                local.assert_called_once()
                self.assertTrue(thread.is_alive())
                thread.join(1)
                self.assertFalse(thread.is_alive())
        finally:
            server.close()
            thread.join(3)
        self.assertEqual(self.recording_row(queued['id'])['state'], 'outcome_unknown')

    def test_delete_now_fences_inflight_worker_and_delete_recording_enqueues_ledger(self):
        self.enable_meetings()
        queued, sealed, parts = self.queued_recording()
        rid = queued['id']
        release = threading.Event()

        def delayed(_request):
            release.wait(5)
            return []

        server = _TLSMockServer(
            self.ca_path, self.cert_path, self.key_path, delayed,
        )
        errors = []

        def worker_entry():
            try:
                with self.pinned_transport(server):
                    meetings_api.meeting_worker_tick()
            except BaseException as exc:
                errors.append(type(exc).__name__)

        thread = threading.Thread(target=worker_entry, daemon=True)
        thread.start()
        self.assertTrue(server.request_received.wait(5), 'worker did not send request')
        self.assertIsNotNone(self.recording_row(rid)['sending_started_at'])
        deleted = self.editor_client.delete(f'/api/meetings/{rid}/audio')
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json()['workspace_id'], str(DEFAULT))
        self.assertEqual(deleted.json()['note_id'], str(self.nid))
        self.assertEqual(deleted.json()['state'], 'cancelled')
        self.assertFalse(deleted.json()['audio_present'])
        after_delete = self.recording_row(rid)
        self.assertEqual(after_delete['state'], 'cancelled')
        self.assertEqual(after_delete['wrapped_audio_key'], '')
        self.assertIsNone(after_delete['claim_token'])
        release.set()
        thread.join(timeout=5)
        server.close()
        self.assertFalse(thread.is_alive())
        self.assertFalse(errors)
        final = self.recording_row(rid)
        self.assertEqual(final['state'], 'cancelled')
        self.assertEqual(final['segments'], [])
        self.assertEqual(final['wrapped_audio_key'], '')
        self.assertTrue(all(part['cleanup_state'] == 'pending_delete' for part in self.part_rows(rid)))
        ledger = self.ledger_rows()
        self.assertEqual(len(ledger), len(parts))
        self.assertTrue(all(item['reason'] == 'manual_delete' for item in ledger))
        self.assertIsNone(self.editor_client.get(f'/api/meetings/{rid}').json()['transcript'])

        # Delete recording enqueues all remaining object keys, deletes row, ledger survives.
        queued2, sealed2, parts2 = self.queued_recording()
        rid2 = queued2['id']
        object_keys = {part['object_key'] for part in self.part_rows(rid2)}
        deleted = self.editor_client.delete(f'/api/meetings/{rid2}')
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json(), {
            'ok': True, 'id': rid2, 'workspace_id': str(DEFAULT), 'note_id': str(self.nid),
        })
        self.assertIsNone(self.editor_client.get(f'/api/meetings/{rid2}').json().get('id'))
        self.assertIsNone(self.recording_row(rid2))
        self.assertEqual(self.part_rows(rid2), [])
        surviving = {item['object_key'] for item in self.ledger_rows()}
        self.assertTrue(object_keys <= surviving)
        with self.db() as c:
            c.execute('DELETE FROM jobs WHERE note_id=%s', (self.nid,))
            c.execute('DELETE FROM versions WHERE note_id=%s', (self.nid,))
            c.execute('DELETE FROM notes WHERE id=%s AND title=%s', (self.nid, 'Synthetic'))
        # Ledger rows still survive note deletion.
        self.assertTrue(object_keys <= {item['object_key'] for item in self.ledger_rows()})
        # Recreate the note for fixture teardown symmetry not required.

    def test_sweeper_24h_audio_7d_draft_and_orphan_cleanup(self):
        self.enable_meetings()
        # Expired raw audio: destroyed, parts pending_delete, ledger reason expired.
        created = self.create_ok()
        rid = created['id']
        self.assertEqual(self.upload_part(rid, 0, self.audio_part(b'EXPIRE')).status_code, 200)
        with self.db() as c:
            c.execute(
                "UPDATE meeting_recordings SET expires_at=now()-interval '1 hour' WHERE id=%s",
                (rid,),
            )
        first = meetings_api.sweep_meetings()
        self.assertEqual(first['expired_audio'], 1)
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'expired')
        self.assertEqual(row['error_code'], 'audio_expired')
        self.assertEqual(row['wrapped_audio_key'], '')
        self.assertTrue(all(
            part['cleanup_state'] in ('pending_delete', 'deleted')
            for part in self.part_rows(rid)
        ))
        self.assertEqual(len(self.ledger_rows()), 1)
        self.assertEqual(self.ledger_rows()[0]['reason'], 'expired')
        meetings_api.sweep_meetings()
        self.assertEqual(self.s3.objects, {})
        self.assertEqual(self.s3.versions, {})
        self.assertIsNotNone(self.ledger_rows()[0]['deleted_at'])
        self.assertEqual(self.part_rows(rid)[0]['cleanup_state'], 'deleted')

        # Expired 7-day private transcript draft is cleared but note revision survives.
        with self.db() as c:
            segments = json.dumps([{
                'speaker_id': '0', 'start_ms': 0, 'end_ms': 500,
                'text': 'DRAFT-SECRET',
            }])
            c.execute(
                '''UPDATE meeting_recordings SET state='ready', segments=%s::jsonb,
                     speaker_labels=%s::jsonb, draft_expires_at=now()-interval '1 day'
                   WHERE id=%s''',
                (segments, json.dumps({'0': '민지'}), rid),
            )
        with self.db() as c:
            note_before = c.execute('SELECT rev,body FROM notes WHERE id=%s', (self.nid,)).fetchone()
        result = meetings_api.sweep_meetings()
        self.assertEqual(result['expired_drafts'], 1)
        row = self.recording_row(rid)
        self.assertEqual(row['state'], 'expired')
        self.assertEqual(row['segments'], [])
        self.assertEqual(row['speaker_labels'], {})
        self.assertIsNone(self.editor_client.get(f'/api/meetings/{rid}').json()['transcript'])
        with self.db() as c:
            note_after = c.execute('SELECT rev,body FROM notes WHERE id=%s', (self.nid,)).fetchone()
        self.assertEqual(dict(note_after), dict(note_before))

        # Orphan unattached reservation and pending_delete object are collected.
        created2 = self.create_ok()
        rid2 = created2['id']
        orphan_key = 'meetings/orphan/stale-object'
        self.s3.put_object(Bucket='wiki', Key=orphan_key, Body=b'orphan-data')
        with self.db() as c:
            c.execute(
                '''INSERT INTO meeting_parts(
                     workspace_id,recording_id,ordinal,object_key,bytes,sha256,
                     encryption_meta,cleanup_state,attached,created_at
                   ) VALUES(%s,%s,7,%s,10,%s,'{}'::jsonb,'active',false,
                            now()-interval '2 hours')''',
                (DEFAULT, rid2, orphan_key, 'b' * 64),
            )
            c.execute(
                '''INSERT INTO meeting_parts(
                     workspace_id,recording_id,ordinal,object_key,bytes,sha256,
                     encryption_meta,cleanup_state,attached
                   ) VALUES(%s,%s,8,%s,10,%s,'{}'::jsonb,'pending_delete',false)''',
                (DEFAULT, rid2, 'meetings/orphan/pending-object', 'c' * 64),
            )
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan')''',
                ('meetings/orphan/pending-object', DEFAULT),
            )
        result = meetings_api.sweep_meetings()
        self.assertEqual(result['ledger_deleted'], 0)
        pending = self.ledger_rows('meetings/orphan/pending-object')[0]
        self.assertIsNone(pending['deleted_at'])
        self.assertTrue(meetings_api._future(pending['reconcile_until']))
        # Stale unattached was enqueued and row removed; next sweep deletes object.
        self.assertIsNone(
            next((p for p in self.part_rows(rid2) if p['ordinal'] == 7), None),
        )
        self.assertEqual(len(self.ledger_rows(orphan_key)), 1)
        meetings_api.sweep_meetings()
        self.assertNotIn(orphan_key, self.s3.objects)
        self.assertIsNone(self.ledger_rows(orphan_key)[0]['deleted_at'])
        self.assertTrue(meetings_api._future(self.ledger_rows(orphan_key)[0]['reconcile_until']))

    def test_staged_data_never_leaks_to_search_mcp_graph_export_or_embeddings(self):
        self.enable_meetings()
        queued, _sealed, parts = self.queued_recording(duration_ms=2000)
        rid = queued['id']
        # Put a ready draft with sentinel text and label to test exposure paths.
        with self.db() as c:
            c.execute(
                '''UPDATE meeting_recordings SET state='ready', wrapped_audio_key='',
                     wrapped_audio_key_id='', wrapped_audio_key_version=NULL,
                     segments=%s::jsonb, speaker_labels=%s::jsonb
                   WHERE id=%s''',
                (
                    json.dumps([{
                        'speaker_id': '0', 'start_ms': 0, 'end_ms': 1000,
                        'text': 'MEETING-TRANSCRIPT-LEAK-SENTINEL',
                    }]),
                    json.dumps({'0': 'LEAK-SPEAKER-SENTINEL'}),
                    rid,
                ),
            )
        scope = AccessScope(Principal(OWNER, DEFAULT))
        from app import read_service
        self.patches.enter_context(patch.object(read_service, 'db', self.db))
        self.patches.enter_context(patch.object(read_service, 'graph', side_effect=AssertionError('graph used')))
        search = read_service.search_notes('LEAK-SENTINEL', 'keyword', scope)
        self.assertEqual(search, [])
        search2 = read_service.search_notes('Synthetic', 'keyword', scope)
        self.assertNotIn('MEETING-TRANSCRIPT-LEAK-SENTINEL', json.dumps(search2, ensure_ascii=False))
        graph = read_service.graph_data(scope)
        self.assertNotIn('LEAK-SENTINEL', json.dumps(graph, ensure_ascii=False))
        self.assertNotIn('MEETING-TRANSCRIPT', json.dumps(graph, ensure_ascii=False))
        exported = self.owner_client.get('/api/export')
        self.assertEqual(exported.status_code, 200)
        self.assertTrue(exported.headers['content-type'].startswith('application/zip'))
        self.assertNotIn(b'MEETING-TRANSCRIPT-LEAK-SENTINEL', exported.content)
        # MCP tools use the same SQL/read support and never meeting tables.
        from app import mcp_surface, organization
        self.patches.enter_context(patch.object(mcp_surface, 'db', self.db))
        self.patches.enter_context(patch.object(organization, 'db', self.db))
        token = 'synthetic-mcp-' + secrets.token_hex(8)
        tid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                '''INSERT INTO mcp_tokens(
                     id,label,token_hash,note_ids,scopes,expires,issuer_id,
                     workspace_id,scope_type
                   ) VALUES(%s,'synthetic',%s,ARRAY[%s::uuid],
                            ARRAY['read','search','links'],now()+interval '1 hour',
                            %s,%s,'notes')''',
                (tid, __import__('hashlib').sha256(token.encode()).hexdigest(), self.nid, OWNER, DEFAULT),
            )
        ctx = SimpleNamespace(request_context=SimpleNamespace(
            request=SimpleNamespace(headers={'authorization': 'Bearer ' + token}),
        ))
        for tool in (mcp_surface.list_notes, mcp_surface.links, mcp_surface.backlinks):
            result = tool(self.nid, ctx) if tool is not mcp_surface.list_notes else tool(ctx)
            self.assertNotIn('LEAK-SENTINEL', json.dumps(result.structuredContent, ensure_ascii=False))
        mcp_search = mcp_surface.search('LEAK-SENTINEL', ctx, mode='keyword')
        self.assertEqual(mcp_search.structuredContent['data'], [])
        mcp_read = mcp_surface.read(self.nid, ctx)
        self.assertNotIn('LEAK-SENTINEL', json.dumps(mcp_read.structuredContent, ensure_ascii=False))
        # Embedding/index storage never receives staged audio, transcript or labels.
        with self.db() as c:
            for table in ('chunks', 'retrieval_chunks', 'knowledge_state'):
                if not c.execute('SELECT to_regclass(%s) AS t', (table,)).fetchone()['t']:
                    continue
                rows = c.execute(f'SELECT row_to_json(t) AS row FROM {table} t').fetchall()
                blob = json.dumps(rows, default=str, ensure_ascii=False)
                self.assertNotIn('LEAK-SENTINEL', blob)
                self.assertNotIn('MEETING-TRANSCRIPT', blob)
        # Note remains unchanged by staging/draft data.
        with self.db() as c:
            note = c.execute('SELECT title,body FROM notes WHERE id=%s', (self.nid,)).fetchone()
        self.assertNotIn('LEAK-SENTINEL', note['title'] + note['body'])
        self.assertEqual(len(parts), len(self.part_rows(rid)))

    def test_adoption_default_off_returns_404_before_parsing_or_io(self):
        self.enable_meetings()
        rid = self.ready_recording()
        with self.flag(None), \
                patch.object(meetings_api, 'db', side_effect=AssertionError('meeting DB used')), \
                patch.object(store, 'upload_note_object', side_effect=AssertionError('note S3 used')), \
                patch.object(store, 's3_client', side_effect=AssertionError('note S3 client used')):
            for path in (
                f'/api/meetings/{rid}/adopt/preview',
                f'/api/meetings/{rid}/adopt',
            ):
                response = self.editor_client.post(
                    path,
                    content=b'{malformed-json-sentinel',
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(response.status_code, 404, response.text)
                self.assertEqual(response.json()['detail'], 'meetings_disabled')
                self.assertNotIn(b'malformed-json-sentinel', response.content)
                self.assertEqual(response.headers.get('cache-control'), 'no-store')

    def test_adoption_creator_only_auth_csrf_and_validation_redaction(self):
        self.enable_meetings()
        private = self.insert_note(restricted=True)
        rid = self.ready_recording()
        preview_body = {
            'mode': 'append',
            'target_note_id': private,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        for client in (self.editor2_client, self.owner_client, self.other_client):
            self.assertEqual(
                self.adopt_preview(rid, preview_body, client=client).status_code,
                404,
            )
            self.assertEqual(
                self.adopt_commit(
                    rid, preview_body | {'proposal_digest': '0' * 64, 'human_confirmed': True},
                    client=client,
                ).status_code,
                404,
            )
        self.assertEqual(
            self.adopt_preview(rid, preview_body, client=self.viewer_client).status_code,
            403,
        )
        unauth = TestClient(_MAIN.app, base_url=_MAIN.ORIGIN)
        self.addCleanup(unauth.close)
        self.assertEqual(
            unauth.post(f'/api/meetings/{rid}/adopt/preview', json=preview_body).status_code,
            401,
        )
        bad_origin = self.adopt_preview(
            rid, preview_body,
        )  # valid nested request below performs CSRF checks
        self.assertEqual(bad_origin.status_code, 200)
        self.assertEqual(bad_origin.headers.get('cache-control'), 'no-store')
        digest = bad_origin.json()['proposal_digest']
        wrong_origin = self.editor_client.post(
            f'/api/meetings/{rid}/adopt/preview', json=preview_body,
            headers={'Origin': 'https://other.invalid'},
        )
        self.assertEqual(wrong_origin.status_code, 403)
        wrong_csrf = self.editor_client.post(
            f'/api/meetings/{rid}/adopt/preview', json=preview_body,
            headers={'X-CSRF': 'wrong'},
        )
        self.assertEqual(wrong_csrf.status_code, 403)

        sentinel = 'validation-sentinel-secret'
        invalid_bodies = [
            b'', b'{', b'[]', b'null', b'"x"',
            b'{"mode":"append","target_note_id":"' + sentinel.encode() + b'","expected_note_revision":1,"expected_recording_revision":1}',
            b'{"mode":"append","target_note_id":"' + private.encode() + b'","expected_note_revision":0,"expected_recording_revision":1}',
            b'{"mode":"append","target_note_id":"' + private.encode() + b'","expected_note_revision":1,"expected_recording_revision":1,"title":null}',
            b'{"mode":"append","target_note_id":"' + private.encode() + b'","expected_note_revision":1,"expected_recording_revision":1,"title":"x"}',
            b'{"mode":"append","target_note_id":"' + private.encode() + b'","expected_note_revision":1,"expected_recording_revision":1,"extra":1}',
            b'{"mode":"create","title":"X","expected_recording_revision":1,"target_note_id":"' + private.encode() + b'"}',
            b'{"mode":"create","title":"X","expected_recording_revision":1,"target_note_id":null}',
            b'{"mode":"create","title":"X","expected_recording_revision":1,"expected_note_revision":null}',
            b'{"mode":"create","title":"..\\\\bad","expected_recording_revision":1}',
            b'{"mode":"create","title":"[[bad]]","expected_recording_revision":1}',
            b'{"mode":"create","title":"","expected_recording_revision":1}',
            b'{"mode":"other","expected_recording_revision":1}',
            b'{"mode":"append","target_note_id":"' + private.encode() + b'","expected_note_revision":1}',
        ]
        for raw in invalid_bodies:
            with self.subTest(raw=raw):
                response = self.editor_client.post(
                    f'/api/meetings/{rid}/adopt/preview',
                    content=raw,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(response.status_code, 400, response.text)
                self.assertNotIn(sentinel.encode(), response.content)
                self.assertEqual(response.json()['detail'], 'meeting_request_invalid')
        false_confirm = self.adopt_commit(
            rid, preview_body | {'proposal_digest': digest, 'human_confirmed': False},
        )
        self.assertEqual(false_confirm.status_code, 403)
        self.assertEqual(false_confirm.json()['detail'], 'adoption_confirmation_required')
        missing_confirm = self.adopt_commit(
            rid, preview_body | {'proposal_digest': digest},
        )
        self.assertEqual(missing_confirm.status_code, 403)
        self.assertEqual(missing_confirm.json()['detail'], 'adoption_confirmation_required')
        bad_digest = self.adopt_commit(
            rid, preview_body | {'proposal_digest': 'z' * 64, 'human_confirmed': True},
        )
        self.assertEqual(bad_digest.status_code, 400)
        self.assertEqual(self.note_row(private)['rev'], 1)

    def test_adoption_append_private_target_preserves_body_and_escapes(self):
        self.enable_meetings()
        old_body = '\ufeff# Notes\r\nFirst line'
        target = self.insert_note(
            restricted=True, body=old_body, title='Private Target',
        )
        hostile_label = (
            '<script>alert(1)</script> **Evil** [[Secret]] '
            '[x](https://evil.invalid) _em_ `code` ~strike~ '
            '![img](https://evil.invalid/i.png) & "q" \'s\' \\ '
            + ''.join(chr(code) for code in range(0x80, 0xa0))
        )
        hostile_text = (
            '회의 시작 <b>bold</b> **not-bold** [[Secret Note]] '
            '[link](https://evil.invalid) ![img](x) `code` _u_ ~s~ '
            '> quote & "q" \'s\' \\ \n# injected '
            + '\u0085\u009b' + ''.join(chr(code) for code in range(0x80, 0xa0))
        )
        rid = self.ready_recording(
            segments=[
                {
                    'speaker_id': '0', 'start_ms': 194000, 'end_ms': 195000,
                    'text': hostile_text,
                },
                {
                    'speaker_id': '1', 'start_ms': 195000, 'end_ms': 196000,
                    'text': '네 알겠습니다.',
                },
            ],
            labels={'0': hostile_label, '1': '민지'},
        )
        request_body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, request_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.headers.get('cache-control'), 'no-store')
        payload = preview.json()
        markdown = payload['markdown']
        self.assertEqual(payload['mode'], 'append')
        self.assertEqual(payload['recording_id'], rid)
        self.assertEqual(payload['recording_revision'], 1)
        self.assertEqual(payload['target_note_id'], target)
        self.assertEqual(payload['expected_note_revision'], 1)
        self.assertEqual(payload['title'], 'Private Target')
        self.assertEqual(payload['target_readers'], 2)
        self.assertFalse(payload['public_read'])
        self.assertTrue(payload['restricted'])
        self.assertFalse(payload['has_share_links'])
        self.assertFalse(payload['has_direct_shares'])
        self.assertTrue(payload['has_grants'])
        self.assertFalse(payload['collaborative'])
        self.assertEqual(
            payload['rendered_sha256'],
            hashlib.sha256(markdown.encode('utf-8')).hexdigest(),
        )
        self.assertRegex(payload['proposal_digest'], r'^[0-9a-f]{64}$')
        self.assertRegex(payload['audience_digest'], r'^[0-9a-f]{64}$')
        lines = markdown.split('\r\n')
        self.assertEqual(len(lines), 2)
        self.assertEqual(len(markdown.splitlines()), 2)
        self.assertEqual(lines[0], f'\\[00:03:14\\] **{meetings_api._escape_markdown_text(hostile_label).strip()}** {meetings_api._escape_markdown_text(hostile_text).strip()}')
        self.assertEqual(lines[1], '\\[00:03:15\\] **민지** 네 알겠습니다.')
        self.assertNotIn('<', markdown)
        self.assertNotIn('>', markdown)
        self.assertNotIn('[[', markdown)
        self.assertNotIn(']]', markdown)
        self.assertNotIn('<script', markdown)
        self.assertIn('&lt;script&gt;', markdown)
        self.assertIn('&amp;', markdown)
        self.assertFalse(any(0x7f <= ord(ch) <= 0x9f for ch in markdown))
        from app.markdown import md, targets
        rendered = md.render(markdown)
        self.assertNotIn('<script', rendered)
        self.assertNotIn('<img', rendered)
        self.assertNotIn('<a ', rendered)
        self.assertEqual(rendered.count('<strong>'), 2)
        self.assertEqual(targets(markdown), [])

        commit_body = request_body | {
            'proposal_digest': payload['proposal_digest'],
            'human_confirmed': True,
        }
        commit = self.adopt_commit(rid, commit_body)
        self.assertEqual(commit.status_code, 200, commit.text)
        result = commit.json()
        self.assertTrue(result['ok'])
        self.assertEqual(result['mode'], 'append')
        self.assertEqual(result['note_id'], target)
        self.assertEqual(result['revision'], 2)
        self.assertEqual(result['recording_revision'], 2)
        self.assertEqual(result['rendered_sha256'], payload['rendered_sha256'])
        expected_body = old_body + '\r\n\r\n' + markdown
        note = self.note_row(target)
        self.assertEqual(note['rev'], 2)
        self.assertTrue(note['body'].startswith(old_body))
        self.assertEqual(note['body'], expected_body)
        self.assertEqual(note['title'], 'Private Target')
        with self.db() as c:
            versions = c.execute(
                'SELECT rev,object_key FROM versions WHERE note_id=%s ORDER BY rev',
                (target,),
            ).fetchall()
            self.assertEqual([int(row['rev']) for row in versions], [2])
            version_row = c.execute(
                'SELECT actor_id FROM version_metadata WHERE note_id=%s AND rev=2',
                (target,),
            ).fetchone()
            self.assertEqual(str(version_row['actor_id']), self.editor_id)
            job = c.execute(
                'SELECT wanted FROM jobs WHERE note_id=%s', (target,),
            ).fetchone()
            self.assertEqual(int(job['wanted']), 2)
            rec = c.execute(
                'SELECT revision,segments,speaker_labels FROM meeting_recordings WHERE id=%s',
                (rid,),
            ).fetchone()
            self.assertEqual(int(rec['revision']), 2)
        key = versions[0]['object_key']
        self.assertEqual(self.objects[key], expected_body.encode('utf-8'))
        self.assertEqual(len(self.part_rows(rid)), 0)

        retry = self.adopt_commit(rid, commit_body)
        self.assertEqual(retry.status_code, 409, retry.text)
        self.assertEqual(retry.json()['detail'], 'meeting_revision_conflict')
        self.assertEqual(self.note_row(target)['body'], expected_body)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM versions WHERE note_id=%s', (target,),
                ).fetchone()['n'],
                1,
            )
            self.assertEqual(
                int(c.execute(
                    'SELECT revision FROM meeting_recordings WHERE id=%s', (rid,),
                ).fetchone()['revision']),
                2,
            )

    def test_adoption_create_atomic_restricted_creator_only_note(self):
        self.enable_meetings()
        rid = self.ready_recording()
        raw_title = '  New Meeting Note  '
        request_body = {
            'mode': 'create',
            'title': raw_title,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, request_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        payload = preview.json()
        self.assertEqual(payload['mode'], 'create')
        self.assertIsNone(payload['target_note_id'])
        self.assertIsNone(payload['expected_note_revision'])
        self.assertEqual(payload['title'], 'New Meeting Note')
        self.assertEqual(payload['target_readers'], 2)
        self.assertFalse(payload['public_read'])
        self.assertTrue(payload['restricted'])
        self.assertFalse(payload['has_share_links'])
        self.assertFalse(payload['has_direct_shares'])
        self.assertTrue(payload['has_grants'])
        self.assertFalse(payload['collaborative'])
        expected_markdown = (
            '\\[00:03:14\\] **민지** 회의를 시작합니다.\n'
            '\\[00:03:15\\] **준** 네 알겠습니다.'
        )
        self.assertEqual(payload['markdown'], expected_markdown)
        commit_body = request_body | {
            'proposal_digest': payload['proposal_digest'],
            'human_confirmed': True,
        }
        commit = self.adopt_commit(rid, commit_body)
        self.assertEqual(commit.status_code, 200, commit.text)
        result = commit.json()
        self.assertTrue(result['ok'])
        self.assertEqual(result['mode'], 'create')
        self.assertEqual(result['revision'], 1)
        self.assertEqual(result['recording_revision'], 2)
        note_id = result['note_id']
        note = self.note_row(note_id)
        self.assertEqual(note['title'], 'New Meeting Note')
        self.assertEqual(note['body'], expected_markdown)
        self.assertEqual(note['rev'], 1)
        self.assertTrue(note['restricted'])
        self.assertIsNone(note['parent_id'])
        self.assertEqual(str(note['workspace_id']), DEFAULT)
        with self.db() as c:
            grants = c.execute(
                '''SELECT subject_kind,subject_id FROM note_grants
                   WHERE note_id=%s ORDER BY subject_kind,subject_id''',
                (note_id,),
            ).fetchall()
            self.assertEqual(
                [(row['subject_kind'], str(row['subject_id'])) for row in grants],
                [('user', self.editor_id)],
            )
            for table, column in (
                ('note_shares', 'note_id'),
                ('share_links', 'note_id'),
                ('collaboration_documents', 'note_id'),
            ):
                self.assertEqual(
                    c.execute(
                        f'SELECT count(*) AS n FROM {table} WHERE {column}=%s',
                        (note_id,),
                    ).fetchone()['n'],
                    0,
                )
            version = c.execute(
                'SELECT rev,object_key FROM versions WHERE note_id=%s', (note_id,),
            ).fetchone()
            self.assertEqual(int(version['rev']), 1)
            meta = c.execute(
                'SELECT actor_id FROM version_metadata WHERE note_id=%s AND rev=1',
                (note_id,),
            ).fetchone()
            self.assertEqual(str(meta['actor_id']), self.editor_id)
            job = c.execute(
                'SELECT wanted FROM jobs WHERE note_id=%s', (note_id,),
            ).fetchone()
            self.assertEqual(int(job['wanted']), 1)
        self.assertEqual(
            self.objects[version['object_key']],
            expected_markdown.encode('utf-8'),
        )

        self.assertEqual(self.editor_client.get(f'/api/notes/{note_id}').status_code, 200)
        self.assertEqual(self.owner_client.get(f'/api/notes/{note_id}').status_code, 200)
        for client in (self.editor2_client, self.viewer_client, self.other_client):
            self.assertEqual(client.get(f'/api/notes/{note_id}').status_code, 404)
        listed = self.viewer_client.get('/api/notes')
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertNotIn(note_id, [row['id'] for row in listed.json()])

        retry = self.adopt_commit(rid, commit_body)
        self.assertEqual(retry.status_code, 409, retry.text)
        self.assertEqual(retry.json()['detail'], 'meeting_revision_conflict')
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    "SELECT count(*) AS n FROM notes WHERE title='New Meeting Note'",
                ).fetchone()['n'],
                1,
            )
            self.assertEqual(
                int(c.execute(
                    'SELECT revision FROM meeting_recordings WHERE id=%s', (rid,),
                ).fetchone()['revision']),
                2,
            )

    def test_adoption_rejects_mcp_delegations_for_append_and_create(self):
        self.enable_meetings()

        def insert_token(*, scope_type, issuer_id, note_ids=()):
            token_id = str(uuid.uuid4())
            with self.db() as c:
                c.execute(
                    '''INSERT INTO mcp_tokens(
                         id,label,token_hash,note_ids,scopes,expires,issuer_id,
                         workspace_id,scope_type)
                       VALUES(%s,'synthetic',%s,%s::uuid[],%s::text[],
                              now()+interval '1 hour',%s,%s,%s)''',
                    (
                        token_id, secrets.token_hex(32), list(note_ids),
                        ['read'], issuer_id, DEFAULT, scope_type,
                    ),
                )
            return token_id

        def delete_token(token_id):
            with self.db() as c:
                c.execute('DELETE FROM mcp_tokens WHERE id=%s', (token_id,))

        with patch.object(store, 's3', return_value=self.s3):
            private = self.insert_note(restricted=True)
            rid = self.ready_recording()
            append_body = {
                'mode': 'append',
                'target_note_id': private,
                'expected_note_revision': 1,
                'expected_recording_revision': 1,
            }
            create_body = {
                'mode': 'create',
                'title': 'Delegated Create Note',
                'expected_recording_revision': 1,
            }
            baseline_objects = set(self.s3.objects)
            baseline_versions = {
                key: dict(history) for key, history in self.s3.versions.items()
            }

            def assert_clean(baseline_o=baseline_objects, baseline_v=baseline_versions):
                self.assertEqual(set(self.s3.objects), baseline_o)
                self.assertEqual(
                    {key: dict(history) for key, history in self.s3.versions.items()},
                    baseline_v,
                )

            # Append with note-scoped delegation present before preview.
            token = insert_token(
                scope_type='notes', issuer_id=self.editor_id, note_ids=[private],
            )
            preview = self.adopt_preview(rid, append_body)
            self.assertEqual(preview.status_code, 409, preview.text)
            self.assertEqual(preview.json()['detail'], 'audience_too_broad')
            commit = self.adopt_commit(
                rid, append_body | {
                    'proposal_digest': '0' * 64, 'human_confirmed': True,
                },
            )
            self.assertEqual(commit.status_code, 409, commit.text)
            self.assertEqual(commit.json()['detail'], 'audience_too_broad')
            self.assertEqual(self.note_row(private)['rev'], 1)
            delete_token(token)

            # Append and create with workspace-wide delegation before preview.
            for mode_body, expected_note_title in (
                (append_body, None),
                (create_body, 'Delegated Create Note'),
            ):
                with self.subTest(mode=mode_body['mode']):
                    token = insert_token(
                        scope_type='workspace', issuer_id=OWNER,
                    )
                    preview = self.adopt_preview(rid, mode_body)
                    self.assertEqual(preview.status_code, 409, preview.text)
                    self.assertEqual(preview.json()['detail'], 'audience_too_broad')
                    commit = self.adopt_commit(
                        rid, mode_body | {
                            'proposal_digest': '0' * 64,
                            'human_confirmed': True,
                        },
                    )
                    self.assertEqual(commit.status_code, 409, commit.text)
                    self.assertEqual(commit.json()['detail'], 'audience_too_broad')
                    if expected_note_title:
                        with self.db() as c:
                            self.assertEqual(
                                c.execute(
                                    'SELECT count(*) AS n FROM notes WHERE title=%s',
                                    (expected_note_title,),
                                ).fetchone()['n'],
                                0,
                            )
                    delete_token(token)
            assert_clean()
            self.assertEqual(int(self.recording_row(rid)['revision']), 1)

            # Creator workspace delegation is also effective for create.
            token = insert_token(scope_type='workspace', issuer_id=self.editor_id)
            preview = self.adopt_preview(rid, create_body)
            self.assertEqual(preview.status_code, 409, preview.text)
            self.assertEqual(preview.json()['detail'], 'audience_too_broad')
            delete_token(token)
            assert_clean()

            # Append delegation added during staging is rechecked under lock.
            preview = self.adopt_preview(rid, append_body)
            self.assertEqual(preview.status_code, 200, preview.text)
            added_token = [None]

            def add_delegation_after_upload(*args, **kwargs):
                result = original_upload(*args, **kwargs)
                added_token[0] = insert_token(
                    scope_type='workspace', issuer_id=self.editor_id,
                )
                return result

            original_upload = store.upload_note_object
            with patch.object(store, 'upload_note_object', side_effect=add_delegation_after_upload):
                staged = self.adopt_commit(rid, append_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                })
            self.assertEqual(staged.status_code, 409, staged.text)
            self.assertIn(
                staged.json()['detail'],
                ('audience_too_broad', 'Access changed; retry request'),
            )
            assert_clean()
            self.assertEqual(self.note_row(private)['body'], 'Synthetic body')
            self.assertEqual(self.note_row(private)['rev'], 1)
            self.assertEqual(int(self.recording_row(rid)['revision']), 1)
            delete_token(added_token[0])

            # Create delegation added during staging is rechecked under lock.
            preview2 = self.adopt_preview(rid, create_body)
            self.assertEqual(preview2.status_code, 200, preview2.text)
            added_token2 = [None]

            def add_create_delegation_after_upload(*args, **kwargs):
                result = original_upload(*args, **kwargs)
                added_token2[0] = insert_token(
                    scope_type='workspace', issuer_id=OWNER,
                )
                return result

            with patch.object(
                store, 'upload_note_object',
                side_effect=add_create_delegation_after_upload,
            ):
                staged2 = self.adopt_commit(rid, create_body | {
                    'proposal_digest': preview2.json()['proposal_digest'],
                    'human_confirmed': True,
                })
            self.assertEqual(staged2.status_code, 409, staged2.text)
            self.assertIn(
                staged2.json()['detail'],
                ('audience_too_broad', 'Access changed; retry request'),
            )
            assert_clean()
            with self.db() as c:
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM notes WHERE title='Delegated Create Note'",
                    ).fetchone()['n'],
                    0,
                )
            self.assertEqual(int(self.recording_row(rid)['revision']), 1)
            delete_token(added_token2[0])

            # Creator delegation added during create staging is also rejected.
            preview3 = self.adopt_preview(rid, create_body)
            self.assertEqual(preview3.status_code, 200, preview3.text)
            added_token3 = [None]

            def add_creator_create_delegation(*args, **kwargs):
                result = original_upload(*args, **kwargs)
                added_token3[0] = insert_token(
                    scope_type='workspace', issuer_id=self.editor_id,
                )
                return result

            with patch.object(
                store, 'upload_note_object',
                side_effect=add_creator_create_delegation,
            ):
                staged3 = self.adopt_commit(rid, create_body | {
                    'proposal_digest': preview3.json()['proposal_digest'],
                    'human_confirmed': True,
                })
            self.assertEqual(staged3.status_code, 409, staged3.text)
            self.assertIn(
                staged3.json()['detail'],
                ('audience_too_broad', 'Access changed; retry request'),
            )
            assert_clean()
            with self.db() as c:
                self.assertEqual(
                    c.execute(
                        "SELECT count(*) AS n FROM notes WHERE title='Delegated Create Note'",
                    ).fetchone()['n'],
                    0,
                )
            self.assertEqual(int(self.recording_row(rid)['revision']), 1)
            delete_token(added_token3[0])

    def test_adoption_collaboration_conflict_does_not_mask_access_denial(self):
        self.enable_meetings()
        parent = self.insert_note(
            restricted=False, title='Adoption Parent', body='parent body',
        )
        target = self.insert_note(restricted=True, title='Revoked Target')
        rid = self.ready_recording(note_id=parent)
        body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        with self.db() as c:
            c.execute(
                '''INSERT INTO collaboration_documents(
                     note_id,workspace_id,epoch,seed_rev,checkpoint,
                     checkpoint_hash,materialized_rev)
                   VALUES(%s,%s,%s,1,%s,%s,1)''',
                (parent, DEFAULT, str(uuid.uuid4()), b'', 'synthetic-parent'),
            )
            c.execute(
                "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' AND subject_id=%s",
                (target, self.editor_id),
            )
            c.execute('UPDATE notes SET rev=rev+1 WHERE id=%s', (target,))
        preview = self.adopt_preview(rid, body)
        self.assertEqual(preview.status_code, 403, preview.text)
        self.assertEqual(preview.json()['detail'], 'adoption_access_denied')
        commit = self.adopt_commit(
            rid, body | {'proposal_digest': '0' * 64, 'human_confirmed': True},
        )
        self.assertEqual(commit.status_code, 403, commit.text)
        self.assertEqual(commit.json()['detail'], 'adoption_access_denied')
        self.assertEqual(self.note_row(target)['body'], 'Synthetic body')
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)

        # Source recording permission loss also precedes parent collaboration.
        parent2 = self.insert_note(
            restricted=False, title='Adoption Parent Two', body='parent two',
        )
        target2 = self.insert_note(restricted=True, title='Revoked Source Target')
        rid2 = self.ready_recording(note_id=parent2)
        body2 = {
            'mode': 'append',
            'target_note_id': target2,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        with self.db() as c:
            c.execute(
                '''INSERT INTO collaboration_documents(
                     note_id,workspace_id,epoch,seed_rev,checkpoint,
                     checkpoint_hash,materialized_rev)
                   VALUES(%s,%s,%s,1,%s,%s,1)''',
                (parent2, DEFAULT, str(uuid.uuid4()), b'', 'synthetic-parent-two'),
            )
            c.execute(
                "UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",
                (DEFAULT, self.editor_id),
            )
        try:
            demoted = self.adopt_preview(rid2, body2)
            self.assertEqual(demoted.status_code, 403, demoted.text)
            self.assertEqual(demoted.json()['detail'], 'adoption_access_denied')
        finally:
            with self.db() as c:
                c.execute(
                    "UPDATE workspace_members SET role='editor' WHERE workspace_id=%s AND user_id=%s",
                    (DEFAULT, self.editor_id),
                )

    def test_adoption_timestamp_brackets_block_reference_links(self):
        self.enable_meetings()
        old_body = '[00:03:14]: https://evil.invalid\n\nExisting body'
        target = self.insert_note(
            restricted=True, body=old_body, title='Reference Target',
        )
        rid = self.ready_recording(
            segments=[{
                'speaker_id': '0', 'start_ms': 194000, 'end_ms': 195000,
                'text': 'safe transcript',
            }],
            labels={'0': 'Name'},
        )
        body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, body)
        self.assertEqual(preview.status_code, 200, preview.text)
        markdown = preview.json()['markdown']
        self.assertEqual(markdown, '\\[00:03:14\\] **Name** safe transcript')
        commit = self.adopt_commit(rid, body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        })
        self.assertEqual(commit.status_code, 200, commit.text)
        new_body = self.note_row(target)['body']
        self.assertEqual(new_body, old_body + '\n\n' + markdown)
        from app.markdown import md
        rendered = md.render(new_body)
        self.assertNotIn('href="https://evil.invalid"', rendered)
        self.assertNotIn('<a ', rendered)
        self.assertIn('[00:03:14]', rendered)
        self.assertIn('safe transcript', rendered)

    def test_adoption_blocks_broad_shared_granted_and_collaborative_targets(self):
        self.enable_meetings()
        rid = self.ready_recording()
        baseline_objects = set(self.objects)

        def assert_blocked(target, detail, expected_recording_revision=1):
            body = {
                'mode': 'append',
                'target_note_id': target,
                'expected_note_revision': 1,
                'expected_recording_revision': expected_recording_revision,
            }
            preview = self.adopt_preview(rid, body)
            self.assertEqual(preview.status_code, 409, preview.text)
            self.assertEqual(preview.json()['detail'], detail)
            commit = self.adopt_commit(
                rid, body | {'proposal_digest': '0' * 64, 'human_confirmed': True},
            )
            self.assertEqual(commit.status_code, 409, commit.text)
            self.assertEqual(commit.json()['detail'], detail)
            self.assertEqual(self.note_row(target)['rev'], 1)
            self.assertEqual(set(self.objects), baseline_objects)

        # Unrestricted workspace root and unrestricted fresh note.
        assert_blocked(self.nid, 'audience_too_broad')
        assert_blocked(self.insert_note(restricted=False), 'audience_too_broad')

        # Note-scoped public link on an otherwise restricted creator-only note.
        public_target = self.insert_note(restricted=True)
        with self.db() as c:
            c.execute(
                '''INSERT INTO share_links(
                     id,token,scope_type,workspace_id,note_id,access_mode,
                     role,revoked,expires,created_by)
                   VALUES(%s,%s,'note',%s,%s,'public_read','viewer',false,NULL,%s)''',
                (str(uuid.uuid4()), secrets.token_urlsafe(24), DEFAULT, public_target, OWNER),
            )
        assert_blocked(public_target, 'audience_too_broad')

        # Note-scoped invite link counts as a live share link channel.
        invite_target = self.insert_note(restricted=True)
        with self.db() as c:
            c.execute(
                '''INSERT INTO share_links(
                     id,token,scope_type,workspace_id,note_id,access_mode,
                     role,revoked,expires,created_by)
                   VALUES(%s,%s,'note',%s,%s,'invite','viewer',false,NULL,%s)''',
                (str(uuid.uuid4()), secrets.token_urlsafe(24), DEFAULT, invite_target, OWNER),
            )
        assert_blocked(invite_target, 'audience_too_broad')

        # Direct share, other-user grant, group grant and collaborative target.
        share_target = self.insert_note(restricted=True)
        with self.db() as c:
            c.execute(
                '''INSERT INTO note_shares(note_id,user_id,role,created_by)
                   VALUES(%s,%s,'viewer',%s)''',
                (share_target, self.editor2_id, OWNER),
            )
        assert_blocked(share_target, 'audience_too_broad')

        user_grant_target = self.insert_note(restricted=True)
        with self.db() as c:
            c.execute(
                '''INSERT INTO note_grants(note_id,subject_kind,subject_id)
                   VALUES(%s,'user',%s)''',
                (user_grant_target, self.editor2_id),
            )
        assert_blocked(user_grant_target, 'audience_too_broad')

        group_target = self.insert_note(restricted=True)
        group_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO workspace_groups(id,workspace_id,name) VALUES(%s,%s,%s)',
                (group_id, DEFAULT, 'Synthetic private group'),
            )
            c.execute(
                '''INSERT INTO group_members(workspace_id,group_id,user_id)
                   VALUES(%s,%s,%s)''',
                (DEFAULT, group_id, self.editor2_id),
            )
            c.execute(
                '''INSERT INTO note_grants(note_id,subject_kind,subject_id)
                   VALUES(%s,'group',%s)''',
                (group_target, group_id),
            )
        assert_blocked(group_target, 'audience_too_broad')

        collab_target = self.insert_note(restricted=True)
        with self.db() as c:
            c.execute(
                '''INSERT INTO collaboration_documents(
                     note_id,workspace_id,epoch,seed_rev,checkpoint,
                     checkpoint_hash,materialized_rev)
                   VALUES(%s,%s,%s,1,%s,%s,1)''',
                (collab_target, DEFAULT, str(uuid.uuid4()), b'', 'synthetic'),
            )
        assert_blocked(collab_target, 'collaborative_target')

        # Recording revision unchanged by every rejected attempt.
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)

    def test_adoption_stale_revisions_digest_and_revoked_access_ordering(self):
        self.enable_meetings()
        private = self.insert_note(restricted=True)
        rid = self.ready_recording()
        body = {
            'mode': 'append',
            'target_note_id': private,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        self.assertEqual(
            self.adopt_preview(rid, body | {'expected_recording_revision': 2}).json()['detail'],
            'meeting_revision_conflict',
        )
        self.assertEqual(
            self.adopt_preview(rid, body | {'expected_note_revision': 2}).json()['detail'],
            'meeting_revision_conflict',
        )
        preview = self.adopt_preview(rid, body)
        self.assertEqual(preview.status_code, 200, preview.text)
        digest = preview.json()['proposal_digest']
        commit_body = body | {
            'proposal_digest': digest,
            'human_confirmed': True,
        }
        baseline_objects = set(self.objects)
        stale_digest = self.adopt_commit(
            rid, commit_body | {'proposal_digest': '0' * 64},
        )
        self.assertEqual(stale_digest.status_code, 409, stale_digest.text)
        self.assertEqual(stale_digest.json()['detail'], 'adoption_precondition_stale')
        self.assertEqual(self.note_row(private)['rev'], 1)
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)
        self.assertEqual(set(self.objects), baseline_objects)

        # Non-blocking audience drift still changes the recomputed digest.
        new_owner_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s)',
                (new_owner_id, 'synthetic-new-adoption-owner'),
            )
            c.execute(
                "INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(%s,%s,'owner')",
                (DEFAULT, new_owner_id),
            )
        drift = self.adopt_commit(rid, commit_body)
        self.assertEqual(drift.status_code, 409, drift.text)
        self.assertEqual(drift.json()['detail'], 'adoption_precondition_stale')
        self.assertEqual(self.note_row(private)['rev'], 1)
        self.assertEqual(set(self.objects), baseline_objects)
        with self.db() as c:
            c.execute(
                'DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (DEFAULT, new_owner_id),
            )
            c.execute('DELETE FROM app_users WHERE id=%s', (new_owner_id,))

        # Edited target note revision conflict.
        with self.db() as c:
            c.execute(
                "UPDATE notes SET body='Edited elsewhere',rev=rev+1 WHERE id=%s",
                (private,),
            )
        edited = self.adopt_commit(rid, commit_body)
        self.assertEqual(edited.status_code, 409, edited.text)
        self.assertEqual(edited.json()['detail'], 'meeting_revision_conflict')
        self.assertEqual(self.note_row(private)['body'], 'Edited elsewhere')
        self.assertEqual(set(self.objects), baseline_objects)

        # Label patch bumps recording revision and invalidates the old proposal.
        target2 = self.insert_note(restricted=True)
        rid2 = self.ready_recording()
        body2 = body | {'target_note_id': target2}
        preview2 = self.adopt_preview(rid2, body2)
        self.assertEqual(preview2.status_code, 200, preview2.text)
        commit2 = body2 | {
            'proposal_digest': preview2.json()['proposal_digest'],
            'human_confirmed': True,
        }
        patched = self.editor_client.patch(
            f'/api/meetings/{rid2}/labels',
            json={'revision': 1, 'labels': {'0': 'Changed'}},
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        self.assertEqual(patched.json()['revision'], 2)
        stale_recording = self.adopt_commit(rid2, commit2)
        self.assertEqual(stale_recording.status_code, 409, stale_recording.text)
        self.assertEqual(stale_recording.json()['detail'], 'meeting_revision_conflict')
        self.assertEqual(self.note_row(target2)['rev'], 1)
        self.assertEqual(set(self.objects), baseline_objects)

        # Revoked target write is 403 even when revisions and digest drifted.
        target3 = self.insert_note(restricted=True)
        rid3 = self.ready_recording()
        body3 = body | {'target_note_id': target3}
        preview3 = self.adopt_preview(rid3, body3)
        self.assertEqual(preview3.status_code, 200, preview3.text)
        with self.db() as c:
            c.execute(
                "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' AND subject_id=%s",
                (target3, self.editor_id),
            )
            c.execute(
                'UPDATE meeting_recordings SET revision=revision+1 WHERE id=%s',
                (rid3,),
            )
            c.execute('UPDATE notes SET rev=rev+1 WHERE id=%s', (target3,))
        revoked = self.adopt_commit(
            rid3, body3 | {
                'proposal_digest': preview3.json()['proposal_digest'],
                'human_confirmed': True,
            },
        )
        self.assertEqual(revoked.status_code, 403, revoked.text)
        self.assertEqual(revoked.json()['detail'], 'adoption_access_denied')
        self.assertEqual(self.note_row(target3)['body'], 'Synthetic body')
        self.assertEqual(set(self.objects), baseline_objects)

        # Creator demotion is 403 before recording revision conflicts.
        target4 = self.insert_note(restricted=True)
        rid4 = self.ready_recording()
        body4 = body | {'target_note_id': target4}
        preview4 = self.adopt_preview(rid4, body4)
        self.assertEqual(preview4.status_code, 200, preview4.text)
        with self.db() as c:
            c.execute(
                "UPDATE workspace_members SET role='viewer' WHERE workspace_id=%s AND user_id=%s",
                (DEFAULT, self.editor_id),
            )
            c.execute(
                'UPDATE meeting_recordings SET revision=revision+1 WHERE id=%s',
                (rid4,),
            )
        demoted = self.adopt_commit(
            rid4, body4 | {
                'proposal_digest': preview4.json()['proposal_digest'],
                'human_confirmed': True,
            },
        )
        self.assertEqual(demoted.status_code, 403, demoted.text)
        self.assertEqual(demoted.json()['detail'], 'adoption_access_denied')
        with self.db() as c:
            c.execute(
                "UPDATE workspace_members SET role='editor' WHERE workspace_id=%s AND user_id=%s",
                (DEFAULT, self.editor_id),
            )

    def test_adoption_concurrent_retries_do_not_double_append_or_duplicate(self):
        self.enable_meetings()
        from concurrent.futures import ThreadPoolExecutor

        def concurrent_commit(client_a, client_b, rid, commit_body):
            barrier = threading.Barrier(2)

            def call(client):
                barrier.wait(timeout=10)
                response = client.post(
                    f'/api/meetings/{rid}/adopt', json=commit_body,
                )
                return response.status_code, response.json()

            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(call, client) for client in (client_a, client_b)]
                return [future.result(timeout=30) for future in futures]

        # Concurrent append: one succeeds, one conflicts; appended once.
        target = self.insert_note(
            restricted=True, title='Concurrent Append Target', body='Base body',
        )
        rid = self.ready_recording()
        append_body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, append_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        markdown = preview.json()['markdown']
        commit_body = append_body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        }
        client_a, _ = self.new_client(self.editor_id)
        client_b, _ = self.new_client(self.editor_id)
        results = concurrent_commit(client_a, client_b, rid, commit_body)
        self.assertEqual(sorted(status for status, _ in results), [200, 409])
        conflict = next(body for status, body in results if status == 409)
        self.assertIn(
            conflict['detail'],
            (
                'meeting_revision_conflict',
                'adoption_precondition_stale',
                'Access changed; retry request',
            ),
        )
        note = self.note_row(target)
        self.assertEqual(note['rev'], 2)
        self.assertEqual(note['body'].count(markdown), 1)
        self.assertEqual(note['body'], 'Base body\n\n' + markdown)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM versions WHERE note_id=%s', (target,),
                ).fetchone()['n'],
                1,
            )
        self.assertEqual(int(self.recording_row(rid)['revision']), 2)
        self.assertEqual(
            len([key for key in self.objects if key.startswith(f'notes/{target}/')]),
            1,
        )

        # Concurrent create: one note only, one replay conflicts cleanly.
        rid2 = self.ready_recording()
        create_body = {
            'mode': 'create',
            'title': 'Concurrent Create Note',
            'expected_recording_revision': 1,
        }
        preview2 = self.adopt_preview(rid2, create_body)
        self.assertEqual(preview2.status_code, 200, preview2.text)
        commit2 = create_body | {
            'proposal_digest': preview2.json()['proposal_digest'],
            'human_confirmed': True,
        }
        client_c, _ = self.new_client(self.editor_id)
        client_d, _ = self.new_client(self.editor_id)
        results2 = concurrent_commit(client_c, client_d, rid2, commit2)
        self.assertEqual(sorted(status for status, _ in results2), [200, 409])
        conflict2 = next(body for status, body in results2 if status == 409)
        self.assertIn(
            conflict2['detail'],
            (
                'meeting_revision_conflict',
                'adoption_precondition_stale',
                'Access changed; retry request',
            ),
        )
        with self.db() as c:
            notes = c.execute(
                "SELECT id,rev,restricted FROM notes WHERE title='Concurrent Create Note'",
            ).fetchall()
            self.assertEqual(len(notes), 1)
            self.assertEqual(int(notes[0]['rev']), 1)
            self.assertTrue(notes[0]['restricted'])
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM versions WHERE note_id=%s',
                    (notes[0]['id'],),
                ).fetchone()['n'],
                1,
            )
        note_id = str(notes[0]['id'])
        self.assertEqual(int(self.recording_row(rid2)['revision']), 2)
        self.assertEqual(
            len([key for key in self.objects if key.startswith(f'notes/{note_id}/')]),
            1,
        )

    def test_adoption_s3_storage_failure_and_db_rollback_cleanup(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Rollback Target', body='Rollback base',
        )
        prior_key = f'notes/{target}/1-prior-committed.md'
        self.s3.put_object(
            Bucket='wiki', Key=prior_key, Body=b'prior committed body',
        )
        rid = self.ready_recording()
        body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, body)
        self.assertEqual(preview.status_code, 200, preview.text)
        commit_body = body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        }
        baseline_objects = set(self.s3.objects)
        baseline_versions = {
            key: dict(history) for key, history in self.s3.versions.items()
        }
        with self.db() as c:
            versions_before = c.execute(
                'SELECT count(*) AS n FROM versions WHERE note_id=%s', (target,),
            ).fetchone()['n']
            job_row = c.execute(
                'SELECT wanted FROM jobs WHERE note_id=%s', (target,),
            ).fetchone()
            job_before = job_row['wanted'] if job_row is not None else None

        def assert_no_staged_versions():
            self.assertEqual(set(self.s3.objects), baseline_objects)
            self.assertEqual(
                {key: dict(history) for key, history in self.s3.versions.items()},
                baseline_versions,
            )
            self.assertIn(prior_key, self.s3.objects)
            self.assertIn(prior_key, self.s3.versions)
            self.assertEqual(
                sum(
                    1 for key in self.s3.versions
                    if key.startswith(f'notes/{target}/2-')
                ),
                0,
            )

        class FailingS3:
            def __init__(inner):
                inner.deletes = []

            def put_object(inner, **kwargs):
                raise RuntimeError('synthetic-s3-write-failure')

            def delete_object(inner, **kwargs):
                inner.deletes.append(kwargs['Key'])

        failing = FailingS3()
        with patch.object(store, 's3_client', return_value=failing):
            storage_failure = self.adopt_commit(rid, commit_body)
        self.assertEqual(storage_failure.status_code, 502, storage_failure.text)
        self.assertEqual(storage_failure.json()['detail'], 'meeting_storage_failed')
        self.assertEqual(len(failing.deletes), 1)
        assert_no_staged_versions()

        # A rejected save after a successful upload removes its exact version.
        with patch.object(
            store, 'commit_uploaded_note',
            side_effect=RuntimeError('synthetic-rollback-sentinel'),
        ):
            runtime_failure = self.adopt_commit(rid, commit_body)
        self.assertEqual(runtime_failure.status_code, 409, runtime_failure.text)
        self.assertEqual(runtime_failure.json()['detail'], 'meeting_revision_conflict')
        self.assertNotIn(b'synthetic-rollback-sentinel', runtime_failure.content)
        assert_no_staged_versions()
        self.assertEqual(self.note_row(target)['body'], 'Rollback base')
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)

        # Access loss during staging cleans the exact staged version.
        original_upload = store.upload_note_object

        def revoke_after_upload(*args, **kwargs):
            result = original_upload(*args, **kwargs)
            with self.db() as c:
                c.execute(
                    "DELETE FROM note_grants WHERE note_id=%s AND subject_kind='user' AND subject_id=%s",
                    (target, self.editor_id),
                )
            return result

        with patch.object(store, 'upload_note_object', side_effect=revoke_after_upload):
            raced = self.adopt_commit(rid, commit_body)
        if raced.status_code == 403:
            self.assertEqual(raced.json()['detail'], 'adoption_access_denied')
        else:
            self.assertEqual(raced.status_code, 409, raced.text)
            self.assertIn(
                raced.json()['detail'],
                ('Access changed; retry request', 'adoption_access_denied'),
            )
        assert_no_staged_versions()
        self.assertEqual(self.note_row(target)['body'], 'Rollback base')
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)
        with self.db() as c:
            c.execute(
                "INSERT INTO note_grants(note_id,subject_kind,subject_id) VALUES(%s,'user',%s)",
                (target, self.editor_id),
            )

        # Deferred SQL failure at transaction exit returns fixed no-store 500
        # and cleans the exact staged version after rollback.
        with self.db() as c:
            c.execute(
                f'''CREATE FUNCTION {self.schema}.synthetic_deferred_fail()
                    RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN RAISE EXCEPTION 'synthetic-deferred-sentinel'; END $$'''
            )
            c.execute(
                f'''CREATE CONSTRAINT TRIGGER synthetic_deferred_fail
                    AFTER UPDATE ON meeting_recordings
                    DEFERRABLE INITIALLY DEFERRED
                    FOR EACH ROW EXECUTE FUNCTION {self.schema}.synthetic_deferred_fail()'''
            )
        try:
            db_failure = self.adopt_commit(rid, commit_body)
        finally:
            with self.db() as c:
                c.execute('DROP TRIGGER synthetic_deferred_fail ON meeting_recordings')
                c.execute(f'DROP FUNCTION {self.schema}.synthetic_deferred_fail()')
        self.assertEqual(db_failure.status_code, 500, db_failure.text)
        self.assertEqual(db_failure.json()['detail'], 'meeting_commit_failed')
        self.assertEqual(db_failure.headers.get('cache-control'), 'no-store')
        self.assertNotIn(b'synthetic-deferred-sentinel', db_failure.content)
        assert_no_staged_versions()
        note = self.note_row(target)
        self.assertEqual(note['body'], 'Rollback base')
        self.assertEqual(int(note['rev']), 1)
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)
        with self.db() as c:
            self.assertEqual(
                c.execute(
                    'SELECT count(*) AS n FROM versions WHERE note_id=%s', (target,),
                ).fetchone()['n'],
                versions_before,
            )
            job_after = c.execute(
                'SELECT wanted FROM jobs WHERE note_id=%s', (target,),
            ).fetchone()
            self.assertEqual(
                job_after['wanted'] if job_after is not None else None,
                job_before,
            )

        # Uncertain and rollback-proof commit outcomes are covered by the real
        # classifier tests below; this method covers known rollback cleanup.

    def _run_commit_with_driver_failure(self, rid, commit_body, failure_kind):
        original_upload = store.upload_note_object
        original_commit = psycopg.Connection.commit
        armed = [False]
        fired = [False]

        def upload_and_arm(*args, **kwargs):
            result = original_upload(*args, **kwargs)
            armed[0] = True
            return result

        def commit_hook(conn):
            if armed[0] and not fired[0]:
                fired[0] = True
                if failure_kind == 'closed':
                    conn.close()
                    raise psycopg.OperationalError(
                        'synthetic connection closed before commit ack',
                    )
                original_commit(conn)
                if failure_kind == 'closed_after_commit':
                    conn.close()
                    raise psycopg.OperationalError(
                        'synthetic connection closed after commit ack boundary',
                    )
                if failure_kind == 'transaction_unknown':
                    raise pg_errors.TransactionResolutionUnknown(
                        'synthetic transaction resolution unknown',
                    )
                if failure_kind == 'statement_unknown':
                    raise pg_errors.StatementCompletionUnknown(
                        'synthetic statement completion unknown',
                    )
                raise AssertionError('unknown synthetic failure kind')
            return original_commit(conn)

        log_spy = []
        with patch.object(
            store, 'upload_note_object', side_effect=upload_and_arm,
        ), patch.object(
            psycopg.Connection, 'commit', commit_hook,
        ), patch.object(
            store, 'log_ambiguous_commit',
            side_effect=lambda operation: log_spy.append(operation),
        ):
            response = self.adopt_commit(rid, commit_body)
        return response, log_spy

    def test_adoption_uncertain_commit_classifier_preserves_committed_versions(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        scenarios = (
            ('create', 'transaction_unknown', 'Uncertain Classifier Create'),
            ('append', 'transaction_unknown', None),
            ('append', 'statement_unknown', None),
            ('create', 'closed_after_commit', 'Uncertain Closed Commit Create'),
            ('append', 'closed_after_commit', None),
        )
        for index, (mode, failure_kind, title) in enumerate(scenarios):
            with self.subTest(mode=mode, failure=failure_kind, index=index):
                if mode == 'append':
                    target = self.insert_note(
                        restricted=True,
                        title=f'Uncertain Append Target {index}',
                        body='Base body',
                    )
                    request_body = {
                        'mode': 'append',
                        'target_note_id': target,
                        'expected_note_revision': 1,
                        'expected_recording_revision': 1,
                    }
                else:
                    target = None
                    request_body = {
                        'mode': 'create',
                        'title': title,
                        'expected_recording_revision': 1,
                    }
                rid = self.ready_recording()
                preview = self.adopt_preview(rid, request_body)
                self.assertEqual(preview.status_code, 200, preview.text)
                commit_body = request_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                }
                response, log_spy = self._run_commit_with_driver_failure(
                    rid, commit_body, failure_kind,
                )
                self.assertEqual(response.status_code, 500, response.text)
                self.assertEqual(
                    response.json()['detail'], 'meeting_commit_uncertain',
                )
                self.assertEqual(
                    response.headers.get('cache-control'), 'no-store',
                )
                self.assertEqual(log_spy, ['meeting_adoption_commit'])
                with self.db() as c:
                    if mode == 'create':
                        note = c.execute(
                            'SELECT * FROM notes WHERE title=%s', (title,),
                        ).fetchone()
                        self.assertIsNotNone(note)
                        self.assertTrue(note['restricted'])
                        self.assertEqual(int(note['rev']), 1)
                        note_id = str(note['id'])
                    else:
                        note = c.execute(
                            'SELECT * FROM notes WHERE id=%s', (target,),
                        ).fetchone()
                        self.assertEqual(int(note['rev']), 2)
                        self.assertEqual(
                            note['body'],
                            'Base body\n\n' + preview.json()['markdown'],
                        )
                        note_id = target
                    version = c.execute(
                        'SELECT rev,object_key FROM versions WHERE note_id=%s',
                        (note_id,),
                    ).fetchone()
                    self.assertIsNotNone(version)
                    version_key = version['object_key']
                self.assertIn(version_key, self.s3.objects)
                self.assertIn(version_key, self.s3.versions)
                self.assertIn(
                    preview.json()['markdown'].encode('utf-8'),
                    self.s3.objects[version_key],
                )
                self.assertEqual(
                    int(self.recording_row(rid)['revision']), 2,
                )
                ledger = self.ledger_rows(version_key)
                self.assertEqual(len(ledger), 1)
                self.assertEqual(ledger[0]['reason'], 'orphan')
                self.assertTrue(
                    meetings_api._future(ledger[0]['reconcile_until']),
                )
                # The write-ahead obligation exists, but the committed
                # reference guard must protect the referenced version.
                meetings_api.sweep_meetings()
                self.assertIn(version_key, self.s3.objects)
                self.assertIn(version_key, self.s3.versions)
                self.assertIsNotNone(
                    self.ledger_rows(version_key)[0]['deleted_at'],
                )
                with self.db() as c:
                    self.assertIsNotNone(c.execute(
                        'SELECT 1 FROM versions WHERE object_key=%s',
                        (version_key,),
                    ).fetchone())

    def test_adoption_immediate_trigger_and_closed_commit_contracts(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        for mode in ('append', 'create'):
            with self.subTest(failure='immediate', mode=mode):
                title = 'Immediate Trigger Create'
                if mode == 'append':
                    target = self.insert_note(
                        restricted=True,
                        title='Immediate Trigger Target',
                        body='Base body',
                    )
                    request_body = {
                        'mode': 'append',
                        'target_note_id': target,
                        'expected_note_revision': 1,
                        'expected_recording_revision': 1,
                    }
                else:
                    target = None
                    request_body = {
                        'mode': 'create',
                        'title': title,
                        'expected_recording_revision': 1,
                    }
                rid = self.ready_recording()
                preview = self.adopt_preview(rid, request_body)
                self.assertEqual(preview.status_code, 200, preview.text)
                commit_body = request_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                }
                baseline_objects = set(self.s3.objects)
                baseline_versions = {
                    key: dict(history)
                    for key, history in self.s3.versions.items()
                }
                with self.db() as c:
                    c.execute(
                        f'''CREATE FUNCTION {self.schema}.synthetic_immediate_fail_{mode}()
                            RETURNS trigger LANGUAGE plpgsql AS $$
                            BEGIN RAISE EXCEPTION 'synthetic-immediate-sentinel'; END $$'''
                    )
                    c.execute(
                        f'''CREATE TRIGGER synthetic_immediate_fail_{mode}
                            BEFORE UPDATE ON meeting_recordings
                            FOR EACH ROW EXECUTE FUNCTION
                            {self.schema}.synthetic_immediate_fail_{mode}()'''
                    )
                try:
                    response = self.adopt_commit(rid, commit_body)
                finally:
                    with self.db() as c:
                        c.execute(
                            f'DROP TRIGGER synthetic_immediate_fail_{mode} ON meeting_recordings'
                        )
                        c.execute(
                            f'DROP FUNCTION {self.schema}.synthetic_immediate_fail_{mode}()'
                        )
                self.assertEqual(response.status_code, 500, response.text)
                self.assertEqual(
                    response.json()['detail'], 'meeting_commit_failed',
                )
                self.assertEqual(
                    response.headers.get('cache-control'), 'no-store',
                )
                self.assertNotIn(
                    b'synthetic-immediate-sentinel', response.content,
                )
                self.assertEqual(set(self.s3.objects), baseline_objects)
                self.assertEqual(
                    {key: dict(h) for key, h in self.s3.versions.items()},
                    baseline_versions,
                )
                if mode == 'append':
                    note = self.note_row(target)
                    self.assertEqual(note['body'], 'Base body')
                    self.assertEqual(int(note['rev']), 1)
                else:
                    with self.db() as c:
                        self.assertEqual(
                            c.execute(
                                'SELECT count(*) AS n FROM notes WHERE title=%s',
                                (title,),
                            ).fetchone()['n'],
                            0,
                        )
                self.assertEqual(
                    int(self.recording_row(rid)['revision']), 1,
                )

        for mode in ('append', 'create'):
            with self.subTest(failure='closed', mode=mode):
                title = 'Closed Commit Create'
                if mode == 'append':
                    target = self.insert_note(
                        restricted=True,
                        title='Closed Commit Target',
                        body='Base body',
                    )
                    request_body = {
                        'mode': 'append',
                        'target_note_id': target,
                        'expected_note_revision': 1,
                        'expected_recording_revision': 1,
                    }
                else:
                    target = None
                    request_body = {
                        'mode': 'create',
                        'title': title,
                        'expected_recording_revision': 1,
                    }
                rid = self.ready_recording()
                preview = self.adopt_preview(rid, request_body)
                self.assertEqual(preview.status_code, 200, preview.text)
                commit_body = request_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                }
                baseline_objects = set(self.s3.objects)
                baseline_versions = {
                    key: dict(history)
                    for key, history in self.s3.versions.items()
                }
                response, log_spy = self._run_commit_with_driver_failure(
                    rid, commit_body, 'closed',
                )
                self.assertEqual(response.status_code, 500, response.text)
                self.assertEqual(
                    response.json()['detail'], 'meeting_commit_uncertain',
                )
                self.assertEqual(
                    response.headers.get('cache-control'), 'no-store',
                )
                self.assertNotEqual(
                    response.json()['detail'], 'Access changed; retry request',
                )
                self.assertEqual(log_spy, ['meeting_adoption_commit'])
                staged_keys = set(self.s3.objects) - baseline_objects
                self.assertEqual(len(staged_keys), 1)
                staged_key = next(iter(staged_keys))
                self.assertIn(staged_key, self.s3.versions)
                self.assertIn(
                    preview.json()['markdown'].encode('utf-8'),
                    self.s3.objects[staged_key],
                )
                self.assertEqual(
                    set(self.s3.versions) - set(baseline_versions),
                    {staged_key},
                )
                if mode == 'append':
                    note = self.note_row(target)
                    self.assertEqual(note['body'], 'Base body')
                    self.assertEqual(int(note['rev']), 1)
                else:
                    with self.db() as c:
                        self.assertEqual(
                            c.execute(
                                'SELECT count(*) AS n FROM notes WHERE title=%s',
                                (title,),
                            ).fetchone()['n'],
                            0,
                        )
                self.assertEqual(
                    int(self.recording_row(rid)['revision']), 1,
                )

    def test_adoption_delete_failure_enqueues_cleanup_and_protects_committed(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Cleanup Target', body='Cleanup base',
        )
        prior_key = f'notes/{target}/1-prior-committed.md'
        self.s3.put_object(
            Bucket='wiki', Key=prior_key, Body=b'prior committed body',
        )
        with self.db() as c:
            c.execute(
                '''INSERT INTO versions(note_id,rev,title,object_key,deleted)
                   VALUES(%s,1,%s,%s,false)''',
                (target, 'Cleanup Target', prior_key),
            )
        rid = self.ready_recording()
        request_body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, request_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        commit_body = request_body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        }
        original_delete = self.s3.delete_object
        failed = [False]

        def delete_timeout_once(**kwargs):
            if (
                kwargs.get('Key', '').startswith(f'notes/{target}/2-')
                and not failed[0]
            ):
                failed[0] = True
                raise TimeoutError('synthetic delete timeout')
            return original_delete(**kwargs)

        with patch.object(
            self.s3, 'delete_object', side_effect=delete_timeout_once,
        ), patch.object(
            store, 'commit_uploaded_note',
            side_effect=RuntimeError('synthetic rejected save'),
        ):
            response = self.adopt_commit(rid, commit_body)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(
            response.json()['detail'], 'meeting_revision_conflict',
        )
        self.assertEqual(self.note_row(target)['body'], 'Cleanup base')
        self.assertEqual(int(self.note_row(target)['rev']), 1)
        self.assertEqual(self.recording_row(rid)['revision'], 1)
        staged_keys = [
            key for key in self.s3.objects
            if key.startswith(f'notes/{target}/2-')
        ]
        self.assertEqual(len(staged_keys), 1)
        staged_key = staged_keys[0]
        self.assertIn(staged_key, self.s3.versions)
        ledger = self.ledger_rows(staged_key)
        self.assertEqual(len(ledger), 1)
        row = ledger[0]
        self.assertEqual(row['reason'], 'orphan')
        self.assertIsNone(row['deleted_at'])
        self.assertNotIn(preview.json()['markdown'], json.dumps(dict(row), default=str))
        self.assertIn(prior_key, self.s3.objects)
        self.assertIn(prior_key, self.s3.versions)

        with self.db() as c:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan')''',
                (prior_key, DEFAULT),
            )
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     next_try=now(), reconcile_until=now()-interval '1 second'
                   WHERE object_key=%s''',
                (staged_key,),
            )
        delete_calls = []
        restored_delete = self.s3.delete_object

        def record_delete(**kwargs):
            delete_calls.append(dict(kwargs))
            return restored_delete(**kwargs)

        with patch.object(self.s3, 'delete_object', side_effect=record_delete):
            result = meetings_api.sweep_meetings()
        self.assertEqual(result['ledger_deleted'], 1)
        self.assertEqual(result['ledger_failed'], 0)
        self.assertNotIn(staged_key, self.s3.objects)
        self.assertNotIn(staged_key, self.s3.versions)
        self.assertIn(prior_key, self.s3.objects)
        self.assertIn(prior_key, self.s3.versions)
        staged_deletes = [
            call for call in delete_calls if call.get('Key') == staged_key
        ]
        self.assertTrue(staged_deletes)
        self.assertTrue(all(call.get('VersionId') for call in staged_deletes))
        self.assertFalse(
            any(call.get('Key') == prior_key for call in delete_calls),
        )
        self.assertIsNotNone(self.ledger_rows(staged_key)[0]['deleted_at'])
        self.assertIsNotNone(self.ledger_rows(prior_key)[0]['deleted_at'])
        self.assertNotIn(
            preview.json()['markdown'].encode('utf-8'),
            [body for history in self.s3.versions.values()
             for body in history.values() if body is not None],
        )

    def test_adoption_planned_mcp_channels_normalizes_uuid_allowlists(self):
        self.enable_meetings()
        planned_id = str(uuid.uuid4())
        other_id = str(uuid.uuid4())
        token_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                '''INSERT INTO mcp_tokens(
                     id,label,token_hash,note_ids,scopes,expires,issuer_id,
                     workspace_id,scope_type)
                   VALUES(%s,'synthetic',%s,%s::uuid[],%s::text[],
                          now()+interval '1 hour',%s,%s,'notes')''',
                (
                    token_id, secrets.token_hex(32), [planned_id],
                    ['read'], OWNER, DEFAULT,
                ),
            )
            row = c.execute(
                'SELECT note_ids FROM mcp_tokens WHERE id=%s', (token_id,),
            ).fetchone()
            self.assertTrue(
                any(isinstance(item, uuid.UUID) for item in row['note_ids']),
            )
            channels = meetings_api._planned_mcp_channels(
                c, DEFAULT, {OWNER}, planned_id,
            )
            self.assertEqual(len(channels), 1)
            self.assertEqual(channels[0]['scope_type'], 'notes')
            self.assertEqual(channels[0]['note_allowlist'], [planned_id])
            self.assertEqual(
                meetings_api._planned_mcp_channels(
                    c, DEFAULT, {OWNER}, other_id,
                ),
                [],
            )

        class FakeResult:
            def __init__(self, rows):
                self.rows = rows

            def fetchall(self):
                return self.rows

        class FakeConnection:
            def execute(self, sql, params=None):
                return FakeResult([{
                    'id': uuid.UUID(token_id),
                    'workspace_id': DEFAULT,
                    'issuer_id': uuid.UUID(OWNER),
                    'scope_type': 'notes',
                    'scopes': ['read'],
                    'note_ids': [uuid.UUID(planned_id)],
                    'expires': datetime.datetime.now(
                        datetime.timezone.utc,
                    ) + datetime.timedelta(hours=1),
                }])

        channels = meetings_api._planned_mcp_channels(
            FakeConnection(), DEFAULT, {OWNER}, planned_id,
        )
        self.assertEqual(len(channels), 1)
        self.assertEqual(channels[0]['note_allowlist'], [planned_id])
        self.assertIsInstance(channels[0]['token_id'], str)
        self.assertEqual(
            meetings_api._planned_mcp_channels(
                FakeConnection(), DEFAULT, {OWNER}, other_id,
            ),
            [],
        )

    def test_adoption_cleanup_provisional_delayed_put_after_timeout(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Delayed Put Target', body='Base body',
        )
        rid = self.ready_recording()
        request_body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, request_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        commit_body = request_body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        }
        pending = []
        original_put = self.s3.put_object

        def timeout_put(**kwargs):
            pending.append(dict(kwargs))
            raise TimeoutError('synthetic delayed put timeout')

        with patch.object(self.s3, 'put_object', side_effect=timeout_put):
            response = self.adopt_commit(rid, commit_body)
        self.assertEqual(response.status_code, 502, response.text)
        self.assertEqual(response.json()['detail'], 'meeting_storage_failed')
        self.assertEqual(response.headers.get('cache-control'), 'no-store')
        self.assertEqual(len(pending), 1)
        staged_key = pending[0]['Key']
        self.assertTrue(staged_key.startswith(f'notes/{target}/2-'))
        self.assertNotIn(staged_key, self.s3.objects)
        self.assertNotIn(staged_key, self.s3.versions)
        ledger = self.ledger_rows(staged_key)
        self.assertEqual(len(ledger), 1)
        self.assertEqual(ledger[0]['reason'], 'orphan')
        self.assertIsNone(ledger[0]['deleted_at'])
        self.assertTrue(meetings_api._future(ledger[0]['reconcile_until']))
        self.assertNotIn(
            preview.json()['markdown'], json.dumps(dict(ledger[0]), default=str),
        )
        self.assertEqual(self.note_row(target)['body'], 'Base body')
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)

        # Sweeping before the late PUT sees an empty list but keeps the
        # provisional obligation open for the reconciliation window.
        first = meetings_api.sweep_meetings()
        self.assertEqual(first['ledger_failed'], 0)
        self.assertIsNone(self.ledger_rows(staged_key)[0]['deleted_at'])

        # The timed-out PUT finally lands after the initial empty listing.
        original_put(**pending[0])
        self.assertIn(staged_key, self.s3.objects)
        self.assertIn(staged_key, self.s3.versions)
        with self.db() as c:
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     next_try=now(), reconcile_until=now()-interval '1 second'
                   WHERE object_key=%s''',
                (staged_key,),
            )
        second = meetings_api.sweep_meetings()
        self.assertEqual(second['ledger_deleted'], 1)
        self.assertNotIn(staged_key, self.s3.objects)
        self.assertNotIn(staged_key, self.s3.versions)
        self.assertIsNotNone(self.ledger_rows(staged_key)[0]['deleted_at'])

    def test_adoption_cleanup_acknowledged_delete_leaves_durable_retry(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Ack Delete Target', body='Base body',
        )
        rid = self.ready_recording()
        request_body = {
            'mode': 'append',
            'target_note_id': target,
            'expected_note_revision': 1,
            'expected_recording_revision': 1,
        }
        preview = self.adopt_preview(rid, request_body)
        self.assertEqual(preview.status_code, 200, preview.text)
        commit_body = request_body | {
            'proposal_digest': preview.json()['proposal_digest'],
            'human_confirmed': True,
        }
        original_delete = self.s3.delete_object

        def acknowledged_but_visible(**kwargs):
            if kwargs.get('Key', '').startswith(f'notes/{target}/2-'):
                return {}
            return original_delete(**kwargs)

        with patch.object(
            self.s3, 'delete_object', side_effect=acknowledged_but_visible,
        ), patch.object(
            store, 'commit_uploaded_note',
            side_effect=RuntimeError('synthetic rejected save'),
        ):
            response = self.adopt_commit(rid, commit_body)
        self.assertEqual(response.status_code, 409, response.text)
        staged_keys = [
            key for key in self.s3.objects
            if key.startswith(f'notes/{target}/2-')
        ]
        self.assertEqual(len(staged_keys), 1)
        staged_key = staged_keys[0]
        self.assertIn(staged_key, self.s3.versions)
        ledger = self.ledger_rows(staged_key)
        self.assertEqual(len(ledger), 1)
        self.assertEqual(ledger[0]['reason'], 'orphan')
        self.assertIsNone(ledger[0]['deleted_at'])
        self.assertEqual(self.note_row(target)['body'], 'Base body')
        self.assertEqual(int(self.recording_row(rid)['revision']), 1)

        # The write-ahead reconciliation window defers storage deletion.
        grace = meetings_api.sweep_meetings()
        self.assertEqual(grace['ledger_deleted'], 0)
        self.assertIn(staged_key, self.s3.objects)
        self.assertIsNone(self.ledger_rows(staged_key)[0]['deleted_at'])

        with self.db() as c:
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     next_try=now(), reconcile_until=now()-interval '1 second'
                   WHERE object_key=%s''',
                (staged_key,),
            )
        with patch.object(self.s3, 'delete_object') as delete_spy:
            delete_spy.side_effect = original_delete
            result = meetings_api.sweep_meetings()
        self.assertEqual(result['ledger_deleted'], 1)
        self.assertNotIn(staged_key, self.s3.objects)
        self.assertNotIn(staged_key, self.s3.versions)
        self.assertIsNotNone(self.ledger_rows(staged_key)[0]['deleted_at'])
        staged_calls = [
            call for call in delete_spy.call_args_list
            if call.kwargs.get('Key') == staged_key
        ]
        self.assertTrue(staged_calls)
        self.assertTrue(all(call.kwargs.get('VersionId') for call in staged_calls))

    def test_adoption_cleanup_incomplete_listing_is_retryable(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Truncated Target', body='Base body',
        )
        key = f'notes/{target}/2-truncated-{uuid.uuid4()}.md'
        self.s3.put_object(Bucket='wiki', Key=key, Body=b'orphan transcript bytes')
        with self.db() as c:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan')''',
                (key, DEFAULT),
            )
        version_id = next(iter(self.s3.versions[key]))

        def fake_list(kind):
            def list_versions(**kwargs):
                if kind == 'empty_dict':
                    return {}
                if kind == 'null_truncated':
                    return {
                        'IsTruncated': None,
                        'Versions': [{'Key': key, 'VersionId': version_id}],
                        'DeleteMarkers': [],
                    }
                if kind == 'string_truncated':
                    return {
                        'IsTruncated': 'false',
                        'Versions': [{'Key': key, 'VersionId': version_id}],
                        'DeleteMarkers': [],
                    }
                if kind == 'missing_entry_key':
                    return {
                        'IsTruncated': False,
                        'Versions': [{'VersionId': version_id}],
                        'DeleteMarkers': [],
                    }
                if kind == 'missing_marker':
                    return {
                        'IsTruncated': True,
                        'Versions': [{'Key': key, 'VersionId': version_id}],
                        'DeleteMarkers': [],
                    }
                if kind == 'repeated_cursor':
                    if 'KeyMarker' not in kwargs:
                        return {
                            'IsTruncated': True,
                            'Versions': [],
                            'DeleteMarkers': [],
                            'NextKeyMarker': key,
                            'NextVersionIdMarker': 'same-cursor',
                        }
                    return {
                        'IsTruncated': True,
                        'Versions': [{'Key': key, 'VersionId': version_id}],
                        'DeleteMarkers': [],
                        'NextKeyMarker': key,
                        'NextVersionIdMarker': 'same-cursor',
                    }
                if kind == 'missing_version':
                    return {
                        'IsTruncated': False,
                        'Versions': [{'Key': key, 'VersionId': None}],
                        'DeleteMarkers': [],
                    }
                raise AssertionError('unknown listing kind')
            return list_versions

        for kind in (
            'empty_dict', 'null_truncated', 'string_truncated',
            'missing_entry_key', 'missing_marker', 'repeated_cursor',
            'missing_version',
        ):
            with self.subTest(kind=kind):
                with self.db() as c:
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             deleted_at=NULL, cleanup_token=NULL, attempts=0,
                             next_try=now()
                           WHERE object_key=%s''',
                        (key,),
                    )
                with patch.object(
                    self.s3, 'list_object_versions', side_effect=fake_list(kind),
                ):
                    result = meetings_api.sweep_meetings()
                self.assertEqual(result['ledger_deleted'], 0)
                self.assertEqual(result['ledger_failed'], 1)
                self.assertIn(key, self.s3.objects)
                self.assertIn(key, self.s3.versions)
                row = self.ledger_rows(key)[0]
                self.assertIsNone(row['deleted_at'])
                self.assertGreater(int(row['attempts']), 0)

        with self.db() as c:
            c.execute(
                '''UPDATE meeting_cleanup_ledger SET
                     deleted_at=NULL, cleanup_token=NULL, attempts=0,
                     next_try=now()
                   WHERE object_key=%s''',
                (key,),
            )
        result = meetings_api.sweep_meetings()
        self.assertEqual(result['ledger_deleted'], 1)
        self.assertNotIn(key, self.s3.objects)
        self.assertNotIn(key, self.s3.versions)
        self.assertIsNotNone(self.ledger_rows(key)[0]['deleted_at'])

    def test_adoption_cleanup_rechecks_reference_after_version_listing(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        target = self.insert_note(
            restricted=True, title='Listing Reference Target', body='Base body',
        )
        key = f'notes/{target}/2-listing-{uuid.uuid4()}.md'
        self.s3.put_object(Bucket='wiki', Key=key, Body=b'orphan transcript bytes')
        with self.db() as c:
            c.execute(
                '''INSERT INTO meeting_cleanup_ledger(object_key,workspace_id,reason)
                   VALUES(%s,%s,'orphan')''',
                (key, DEFAULT),
            )
        original_list = self.s3.list_object_versions
        inserted = [False]

        def list_and_insert_reference(**kwargs):
            result = original_list(**kwargs)
            if not inserted[0]:
                inserted[0] = True
                with self.db() as c:
                    c.execute(
                        '''INSERT INTO versions(note_id,rev,title,object_key,deleted)
                           VALUES(%s,1,%s,%s,false)''',
                        (target, 'Committed Reference', key),
                    )
            return result

        delete_calls = []
        original_delete = self.s3.delete_object

        def record_delete(**kwargs):
            delete_calls.append(dict(kwargs))
            return original_delete(**kwargs)

        with patch.object(
            self.s3, 'list_object_versions',
            side_effect=list_and_insert_reference,
        ), patch.object(
            self.s3, 'delete_object', side_effect=record_delete,
        ):
            result = meetings_api.sweep_meetings()
        self.assertTrue(inserted[0])
        self.assertEqual(result['ledger_deleted'], 0)
        self.assertIn(key, self.s3.objects)
        self.assertIn(key, self.s3.versions)
        self.assertFalse(delete_calls)
        self.assertIsNotNone(self.ledger_rows(key)[0]['deleted_at'])
        with self.db() as c:
            self.assertIsNotNone(c.execute(
                'SELECT 1 FROM versions WHERE object_key=%s', (key,),
            ).fetchone())

    def test_adoption_write_ahead_ledger_failure_aborts_before_upload(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        for mode in ('append', 'create'):
            with self.subTest(mode=mode):
                title = f'Ledger Failure Create {mode}'
                if mode == 'append':
                    target = self.insert_note(
                        restricted=True,
                        title='Ledger Failure Append Target',
                        body='Base body',
                    )
                    request_body = {
                        'mode': 'append',
                        'target_note_id': target,
                        'expected_note_revision': 1,
                        'expected_recording_revision': 1,
                    }
                else:
                    target = None
                    request_body = {
                        'mode': 'create',
                        'title': title,
                        'expected_recording_revision': 1,
                    }
                rid = self.ready_recording()
                preview = self.adopt_preview(rid, request_body)
                self.assertEqual(preview.status_code, 200, preview.text)
                commit_body = request_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                }
                baseline_objects = set(self.s3.objects)
                baseline_versions = {
                    key: dict(history)
                    for key, history in self.s3.versions.items()
                }
                baseline_puts = list(self.s3.puts)
                original_db = meetings_api.db
                calls = []

                def fail_ledger_db(*args, **kwargs):
                    calls.append(1)
                    if len(calls) >= 2:
                        raise ConnectionError(
                            'synthetic write-ahead ledger persistence failure',
                        )
                    return original_db(*args, **kwargs)

                with patch.object(
                    meetings_api, 'db', side_effect=fail_ledger_db,
                ):
                    response = self.adopt_commit(rid, commit_body)
                self.assertGreaterEqual(len(calls), 2)
                self.assertEqual(response.status_code, 502, response.text)
                self.assertEqual(
                    response.json()['detail'], 'meeting_storage_failed',
                )
                self.assertEqual(
                    response.headers.get('cache-control'), 'no-store',
                )
                self.assertEqual(self.s3.puts, baseline_puts)
                self.assertEqual(set(self.s3.objects), baseline_objects)
                self.assertEqual(
                    {k: dict(h) for k, h in self.s3.versions.items()},
                    baseline_versions,
                )
                self.assertEqual(self.ledger_rows(), [])
                if mode == 'append':
                    note = self.note_row(target)
                    self.assertEqual(note['body'], 'Base body')
                    self.assertEqual(int(note['rev']), 1)
                else:
                    with self.db() as c:
                        self.assertEqual(
                            c.execute(
                                'SELECT count(*) AS n FROM notes WHERE title=%s',
                                (title,),
                            ).fetchone()['n'],
                            0,
                        )
                self.assertEqual(
                    int(self.recording_row(rid)['revision']), 1,
                )

    def test_adoption_write_ahead_delayed_retry_after_409_reconciles(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        for mode in ('append', 'create'):
            with self.subTest(mode=mode):
                title = f'Write Ahead Create {mode}'
                if mode == 'append':
                    target = self.insert_note(
                        restricted=True,
                        title='Write Ahead Append Target',
                        body='Base body',
                    )
                    request_body = {
                        'mode': 'append',
                        'target_note_id': target,
                        'expected_note_revision': 1,
                        'expected_recording_revision': 1,
                    }
                else:
                    target = None
                    request_body = {
                        'mode': 'create',
                        'title': title,
                        'expected_recording_revision': 1,
                    }
                rid = self.ready_recording()
                preview = self.adopt_preview(rid, request_body)
                self.assertEqual(preview.status_code, 200, preview.text)
                commit_body = request_body | {
                    'proposal_digest': preview.json()['proposal_digest'],
                    'human_confirmed': True,
                }
                original_put = self.s3.put_object
                delayed = []

                def retrying_put(**kwargs):
                    delayed.append(dict(kwargs))
                    response = original_put(**kwargs)
                    if isinstance(response, dict):
                        response = dict(response)
                        response['ResponseMetadata'] = {'RetryAttempts': 1}
                    return response

                original_upload = store.upload_note_object

                def upload_then_change_recording(*args, **kwargs):
                    result = original_upload(*args, **kwargs)
                    with self.db() as c:
                        c.execute(
                            'UPDATE meeting_recordings SET revision=revision+1 WHERE id=%s',
                            (rid,),
                        )
                    return result

                with patch.object(
                    self.s3, 'put_object', side_effect=retrying_put,
                ), patch.object(
                    store, 'upload_note_object',
                    side_effect=upload_then_change_recording,
                ):
                    response = self.adopt_commit(rid, commit_body)
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(
                    response.json()['detail'], 'meeting_revision_conflict',
                )
                self.assertEqual(len(delayed), 1)
                staged_key = delayed[0]['Key']
                self.assertNotIn(staged_key, self.s3.objects)
                self.assertNotIn(staged_key, self.s3.versions)
                ledger = self.ledger_rows(staged_key)
                self.assertEqual(len(ledger), 1)
                self.assertEqual(ledger[0]['reason'], 'orphan')
                self.assertIsNone(ledger[0]['deleted_at'])
                self.assertTrue(meetings_api._future(ledger[0]['reconcile_until']))
                if mode == 'append':
                    note = self.note_row(target)
                    self.assertEqual(note['body'], 'Base body')
                    self.assertEqual(int(note['rev']), 1)
                else:
                    with self.db() as c:
                        self.assertEqual(
                            c.execute(
                                'SELECT count(*) AS n FROM notes WHERE title=%s',
                                (title,),
                            ).fetchone()['n'],
                            0,
                        )

                # First timed-out attempt lands after cleanup cleared the
                # visible SDK retry version.
                original_put(**delayed[0])
                self.assertIn(staged_key, self.s3.objects)
                self.assertIn(staged_key, self.s3.versions)
                grace = meetings_api.sweep_meetings()
                self.assertEqual(grace['ledger_deleted'], 0)
                self.assertIn(staged_key, self.s3.objects)
                self.assertIsNone(self.ledger_rows(staged_key)[0]['deleted_at'])
                with self.db() as c:
                    c.execute(
                        '''UPDATE meeting_cleanup_ledger SET
                             next_try=now(), reconcile_until=now()-interval '1 second'
                           WHERE object_key=%s''',
                        (staged_key,),
                    )
                swept = meetings_api.sweep_meetings()
                self.assertEqual(swept['ledger_deleted'], 1)
                self.assertNotIn(staged_key, self.s3.objects)
                self.assertNotIn(staged_key, self.s3.versions)
                self.assertIsNotNone(
                    self.ledger_rows(staged_key)[0]['deleted_at'],
                )
                self.assertFalse(any(
                    preview.json()['markdown'].encode('utf-8') in body
                    for history in self.s3.versions.values()
                    for body in history.values() if body is not None
                ))

    def test_adoption_db_context_entry_and_exit_failures(self):
        self.enable_meetings()
        self.patches.enter_context(patch.object(store, 's3', return_value=self.s3))
        for mode in ('append', 'create'):
            for failure_kind in ('entry', 'exit'):
                with self.subTest(failure=failure_kind, mode=mode):
                    title = f'Context Failure Create {mode}'
                    if mode == 'append':
                        target = self.insert_note(
                            restricted=True,
                            title=f'Context Failure Target {failure_kind}',
                            body='Base body',
                        )
                        rid = self.ready_recording()
                        request_body = {
                            'mode': 'append',
                            'target_note_id': target,
                            'expected_note_revision': 1,
                            'expected_recording_revision': 1,
                        }
                        preview = self.adopt_preview(rid, request_body)
                        self.assertEqual(preview.status_code, 200, preview.text)
                        commit_body = request_body | {
                            'proposal_digest': preview.json()['proposal_digest'],
                            'human_confirmed': True,
                        }
                    else:
                        target = None
                        rid = self.ready_recording()
                        request_body = {
                            'mode': 'create',
                            'title': title,
                            'expected_recording_revision': 1,
                        }
                        preview = self.adopt_preview(rid, request_body)
                        self.assertEqual(preview.status_code, 200, preview.text)
                        commit_body = request_body | {
                            'proposal_digest': preview.json()['proposal_digest'],
                            'human_confirmed': True,
                        }
                    baseline_objects = set(self.s3.objects)
                    baseline_versions = {
                        key: dict(history)
                        for key, history in self.s3.versions.items()
                    }
                    original_db = meetings_api.db
                    arm = {'ready': False}

                    class ExitFailContext:
                        def __init__(self_ctx, inner):
                            self_ctx.inner = inner

                        def __enter__(self_ctx):
                            return self_ctx.inner.__enter__()

                        def __exit__(self_ctx, exc_type, exc, tb):
                            result = self_ctx.inner.__exit__(exc_type, exc, tb)
                            if arm['ready']:
                                arm['ready'] = False
                                raise RuntimeError(
                                    'synthetic db context exit failure',
                                )
                            return result

                        def __getattr__(self_ctx, name):
                            return getattr(self_ctx.inner, name)

                    def wrapped_db(*args, **kwargs):
                        if failure_kind == 'entry' and arm['ready']:
                            arm['ready'] = False
                            raise ConnectionError('synthetic db open failure')
                        inner = original_db(*args, **kwargs)
                        if failure_kind == 'exit':
                            return ExitFailContext(inner)
                        return inner

                    original_upload = store.upload_note_object

                    def upload_and_arm(*args, **kwargs):
                        result = original_upload(*args, **kwargs)
                        arm['ready'] = True
                        return result

                    with patch.object(
                        meetings_api, 'db', side_effect=wrapped_db,
                    ), patch.object(
                        store, 'upload_note_object', side_effect=upload_and_arm,
                    ):
                        response = self.adopt_commit(rid, commit_body)
                    if failure_kind == 'entry':
                        self.assertEqual(response.status_code, 500, response.text)
                        self.assertEqual(
                            response.json()['detail'], 'meeting_commit_failed',
                        )
                        self.assertEqual(
                            response.headers.get('cache-control'), 'no-store',
                        )
                        self.assertEqual(set(self.s3.objects), baseline_objects)
                        self.assertEqual(
                            {k: dict(h) for k, h in self.s3.versions.items()},
                            baseline_versions,
                        )
                        if mode == 'append':
                            self.assertEqual(
                                self.note_row(target)['body'], 'Base body',
                            )
                            self.assertEqual(int(self.note_row(target)['rev']), 1)
                        else:
                            with self.db() as c:
                                self.assertEqual(
                                    c.execute(
                                        'SELECT count(*) AS n FROM notes WHERE title=%s',
                                        (title,),
                                    ).fetchone()['n'],
                                    0,
                                )
                        self.assertEqual(
                            int(self.recording_row(rid)['revision']), 1,
                        )
                    else:
                        self.assertEqual(response.status_code, 500, response.text)
                        self.assertEqual(
                            response.json()['detail'], 'meeting_commit_uncertain',
                        )
                        self.assertEqual(
                            response.headers.get('cache-control'), 'no-store',
                        )
                        if mode == 'append':
                            note = self.note_row(target)
                            self.assertEqual(int(note['rev']), 2)
                            self.assertEqual(
                                note['body'],
                                'Base body\n\n' + preview.json()['markdown'],
                            )
                            note_id = target
                        else:
                            with self.db() as c:
                                note = c.execute(
                                    'SELECT * FROM notes WHERE title=%s', (title,),
                                ).fetchone()
                            self.assertIsNotNone(note)
                            self.assertTrue(note['restricted'])
                            note_id = str(note['id'])
                        with self.db() as c:
                            version = c.execute(
                                'SELECT object_key FROM versions WHERE note_id=%s',
                                (note_id,),
                            ).fetchone()
                            self.assertIsNotNone(version)
                            version_key = version['object_key']
                        self.assertIn(version_key, self.s3.objects)
                        self.assertIn(version_key, self.s3.versions)
                        self.assertEqual(
                            set(self.s3.objects) - baseline_objects,
                            {version_key},
                        )
                        self.assertEqual(
                            int(self.recording_row(rid)['revision']), 2,
                        )

    def test_validation_redaction_for_meeting_routes(self):
        _load_main()
        fake_request = SimpleNamespace(url=SimpleNamespace(path='/api/meetings/abc/parts/1'))

        async def run():
            response = await _MAIN.invalid_request(
                fake_request, ValueError('raw-secret-input-sentinel'),
            )
            value_response = await _MAIN.bad_value(
                fake_request, ValueError('raw-secret-input-sentinel'),
            )
            return response, value_response

        validation_response, value_response = asyncio.run(run())
        self.assertEqual(validation_response.status_code, 422)
        self.assertEqual(json.loads(validation_response.body), {'detail': 'Invalid meeting request'})
        self.assertNotIn(b'raw-secret-input-sentinel', validation_response.body)
        self.assertEqual(value_response.status_code, 400)
        self.assertEqual(json.loads(value_response.body), {'detail': 'Invalid meeting request'})
        self.assertNotIn(b'raw-secret-input-sentinel', value_response.body)
        for path in (
            '/api/settings/meetings',
            '/api/notes/abc/meetings/preflight',
            '/api/notes/abc/meetings',
            '/api/meetings/abc',
        ):
            fake_request.url.path = path
            self.assertTrue(_MAIN.meeting_route(fake_request))


if __name__ == '__main__':
    unittest.main()
