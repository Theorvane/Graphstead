import base64
import os
import unittest
from unittest.mock import patch

from argon2 import PasswordHasher
from fastapi import HTTPException
from app.owner_setup import credentials, environment_hash


class OwnerConfiguration(unittest.TestCase):
    def test_absent_and_complete_environment(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(environment_hash())
        encoded = PasswordHasher().hash('synthetic-long-password')
        with patch.dict(os.environ, {'OWNER_PASSWORD_HASH_B64': base64.b64encode(encoded.encode()).decode()}, clear=True):
            self.assertEqual(environment_hash(), encoded)

    def test_invalid_config_never_becomes_fresh(self):
        for value in ('', ' ', 'YWJj', '!!!', base64.b64encode(b'$argon2id$v=19$m=65536,t=3,p=4$partial').decode()):
            with self.subTest(value=value), patch.dict(os.environ, {'OWNER_PASSWORD_HASH_B64': value}, clear=True):
                with self.assertRaisesRegex(RuntimeError, 'Invalid owner password configuration'):
                    environment_hash()

    def test_noncanonical_inner_salt_and_hash_rejected(self):
        encoded = PasswordHasher().hash('synthetic-long-password')
        for index in (-2, -1):
            fields = encoded.split('$')
            fields[index] = fields[index][:-1] + 'B'
            with patch.dict(os.environ, {'OWNER_PASSWORD_HASH_B64': base64.b64encode('$'.join(fields).encode()).decode()}, clear=True):
                with self.assertRaisesRegex(RuntimeError, '^Invalid owner password configuration$'):
                    environment_hash()

    def test_library_decoding_failure_is_not_a_password_mismatch(self):
        from argon2.exceptions import VerificationError
        encoded = PasswordHasher().hash('synthetic-long-password')
        with patch.dict(os.environ, {'OWNER_PASSWORD_HASH_B64': base64.b64encode(encoded.encode()).decode()}, clear=True), patch('app.owner_setup.ph') as hasher:
            hasher.verify.side_effect = VerificationError('synthetic decoder failure')
            with self.assertRaisesRegex(RuntimeError, '^Invalid owner password configuration$'):
                environment_hash()

    def test_invalid_bounded_credentials(self):
        for body in ({}, {'username': [], 'password': 'x'*16, 'confirmation': 'x'*16},
                     {'username': '../owner', 'password': 'x'*16, 'confirmation': 'x'*16},
                     {'username': 'owner', 'password': 'short', 'confirmation': 'short'},
                     {'username': 'owner', 'password': 'x'*16, 'confirmation': 'y'*16},
                     {'username': 'owner', 'password': 'x'*1025, 'confirmation': 'x'*1025}):
            with self.assertRaises(HTTPException):
                credentials(body)

    def test_password_length_boundaries(self):
        for length in (11, 12, 1024, 1025):
            password = "x" * length
            body = {"username": "owner", "password": password, "confirmation": password}
            with self.subTest(length=length):
                if 12 <= length <= 1024:
                    self.assertEqual(credentials(body), ("owner", password))
                else:
                    with self.assertRaisesRegex(HTTPException, "12–1024"):
                        credentials(body)
        password = "x" * 12 + "\0"
        with self.assertRaises(HTTPException):
            credentials({"username": "owner", "password": password, "confirmation": password})

    def test_unicode_password_confirmation(self):
        body = {'username': 'owner-1', 'password': '비밀번호안전하게사용하세요123456', 'confirmation': '비밀번호안전하게사용하세요123456'}
        self.assertEqual(credentials(body), (body['username'], body['password']))
