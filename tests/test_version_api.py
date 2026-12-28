"""Version route validation and bounded immutable-object reads."""
import io
import unittest
from contextlib import nullcontext
from unittest.mock import MagicMock, patch

from botocore.exceptions import ClientError
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import version_api as api

NID = '00000000-0000-0000-0000-0000000000cc'
KEY = f'notes/{NID}/1-{NID}.md'
BASE = f'/api/notes/{NID}/versions'
ACK = {'expected_rev': 2, 'confirm_current_access': True}


class VersionAPI(unittest.TestCase):
    def setUp(self):
        self.s3 = self.enterContext(patch.object(api, 's3')).return_value
        self.scope = MagicMock()
        self.db = MagicMock()
        self.enterContext(patch.object(api, 'db', return_value=nullcontext(self.db)))
        app = FastAPI()
        api.register_version_api(app, lambda: {'scope': self.scope}, lambda: {'scope': self.scope})
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_validation_before_storage(self):
        for path in ('/api/notes/bad/versions', BASE + '?limit=0', BASE + '?limit=101',
                     BASE + '?before_rev=-1', BASE + '/0', BASE + '/' + str(2**63)):
            self.assertEqual(self.client.get(path).status_code, 400)
        for obj in ({}, {'expected_rev': 2}, dict(ACK, object_key=KEY),
                    dict(ACK, confirm_current_access=1), dict(ACK, confirm_current_access=False),
                    *(dict(ACK, expected_rev=v) for v in (True, 2.0, '2', 0, -1, 2**63))):
            self.assertEqual(self.client.post(BASE + '/1/restore', json=obj).status_code, 400)
        self.db.execute.assert_not_called()
        self.s3.get_object.assert_not_called()

    def test_denied_before_read(self):
        self.scope.admin.side_effect = HTTPException(403, 'owner only')
        for path in (BASE, BASE + '/1'):
            self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.post(BASE + '/1/restore', json=ACK).status_code, 403)
        self.assertEqual(self.scope.authenticate.call_count, 3)
        self.s3.get_object.assert_not_called()

    def test_invalid_namespace(self):
        for key in (KEY.replace('cc/', 'dd/'), KEY + '\n', KEY.replace('/1-', '/0-'),
                    KEY.replace('.md', '/other'), '../' + KEY, None, 'https://example.invalid'):
            with self.assertRaises(HTTPException) as err:
                api._read_version_body(key, NID)
            self.assertEqual(err.exception.status_code, 502)
        self.s3.get_object.assert_not_called()

    def test_stream_integrity(self):
        for data, size, status in [(b'', 0, 200), ('\ufeff가\r\n가\r🙂\n~~~'.encode(), None, 200),
                                   (b'a'*262144, 262144, 200), (b'a'*262145, None, 502),
                                   (b'a', 2, 502), (b'a', 262145, 502), (b'a', -1, 502),
                                   (b'\xff', 1, 502), (b'\0', 1, 409)]:
            stream = MagicMock(wraps=io.BytesIO(data))
            self.s3.get_object.return_value = {'Body': stream, 'ContentLength': size}
            if status == 200:
                self.assertEqual(api._read_version_body(KEY, NID).encode(), data)
                stream.read.assert_called_once_with(262145)
            else:
                with self.assertRaises(HTTPException) as err:
                    api._read_version_body(KEY, NID)
                self.assertEqual(err.exception.status_code, status)
            stream.close.assert_called_once()
            self.s3.get_object.assert_called_with(Bucket='wiki', Key=KEY)

    def test_failures_redacted_on_wire(self):
        for code, status in [('NoSuchKey', 410), ('NoSuchBucket', 503), ('AccessDenied', 503),
                             ('stream', 503)]:
            self.db.execute.return_value.fetchone.side_effect = [
                {'rev': 2}, None, {'rev': 1, 'object_key': KEY, 'deleted': False}]
            stream = MagicMock()
            stream.read.side_effect = OSError(KEY)
            self.s3.get_object.return_value = {'Body': stream}
            self.s3.get_object.side_effect = None if code == 'stream' else ClientError(
                {'Error': {'Code': code, 'Message': KEY}}, 'GetObject')
            response = self.client.get(BASE + '/1')
            self.assertEqual(response.status_code, status)
            self.assertNotIn(KEY, response.text)
            if code == 'stream':
                stream.close.assert_called_once()
