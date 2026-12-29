"""Synthetic unit and negative tests for local custody and embedding config.

Zero Docker, network, DNS, provider, database, model download or live service
calls. All keys, files, and requests are local synthetic fixtures.
"""
from __future__ import annotations

import ast
import io
import json
import logging
import os
import pathlib
import stat
import tempfile
import unittest
from dataclasses import replace
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet

from app.llm.embedding_config import (
    ENDPOINT_PATH,
    EXTERNAL_BACKEND,
    LIVE_EMBEDDING_HTTP_ENABLED,
    MAX_EMBEDDING_INPUTS,
    MINILM_BACKEND,
    MINILM_DIMENSION,
    MINILM_MODEL,
    EmbeddingConfig,
    GenerationCompatibility,
    build_embedding_request,
    check_generation_compatibility,
    embedding_generation_fingerprint,
)
from app.llm.local_custody import (
    ENVELOPE_FORMAT_VERSION,
    FILE_MODE,
    MASTER_KEY_ENV,
    PREVIOUS_MASTER_KEY_ENV,
    STORAGE_PREFIX,
    CustodyMetadata,
    EncryptedSecret,
    LocalCustodyError,
    decrypt_secret,
    encrypt_secret,
    load_encrypted_secret,
    needs_key_rotation,
    rotate_secret,
    save_encrypted_secret,
    scrub_bytearray,
)
from app.llm.security import SecurityError


class _LocalCustodyBase(unittest.TestCase):
    def setUp(self) -> None:
        self.key = Fernet.generate_key().decode('ascii')
        self.other_key = Fernet.generate_key().decode('ascii')
        self.original_env = {
            name: os.environ.get(name)
            for name in (MASTER_KEY_ENV, PREVIOUS_MASTER_KEY_ENV)
        }
        os.environ[MASTER_KEY_ENV] = self.key
        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
        self.addCleanup(self._restore_env)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def _restore_env(self) -> None:
        for name, value in self.original_env.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def encrypt_fixture(self, value: bytes = b'synthetic-secret-value') -> EncryptedSecret:
        buffer = bytearray(value)
        envelope = encrypt_secret(buffer, updated_at='2026-12-29T00:00:00Z')
        self.assertEqual(buffer, bytearray())
        return envelope

    def external_config(self, **changes):
        defaults = dict(
            backend=EXTERNAL_BACKEND,
            provider='iamrouter',
            base_url='https://router.invalid/v1',
            model='synthetic-embedding-model',
            encrypted_api_key=self.encrypt_fixture(),
            dimension=1024,
            external_enabled=True,
            allow_loopback=False,
        )
        defaults.update(changes)
        return EmbeddingConfig(**defaults)


class LocalCustodyCryptoTests(_LocalCustodyBase):
    def test_encrypt_decrypt_round_trip_and_public_metadata(self) -> None:
        plaintext = b'synthetic-api-key-roundtrip-value'
        envelope = self.encrypt_fixture(plaintext)
        self.assertIsInstance(envelope, EncryptedSecret)
        envelope.validate()
        self.assertEqual(envelope.version, 1)
        self.assertTrue(envelope.key_id.startswith('sha256:'))
        self.assertEqual(len(envelope.key_id), len('sha256:') + 16)
        self.assertTrue(envelope.ciphertext.startswith(STORAGE_PREFIX))
        self.assertEqual(envelope.updated_at, '2026-12-29T00:00:00Z')
        metadata = envelope.metadata()
        self.assertIsInstance(metadata, CustodyMetadata)
        self.assertEqual(metadata.to_public_dict(), {
            'key_id': envelope.key_id,
            'version': 1,
            'present': True,
            'updated_at': '2026-12-29T00:00:00Z',
        })
        self.assertEqual(envelope.to_public_dict(), metadata.to_public_dict())
        decrypted = decrypt_secret(envelope)
        self.assertIsInstance(decrypted, bytearray)
        self.assertEqual(bytes(decrypted), plaintext)
        scrub_bytearray(decrypted)
        self.assertEqual(decrypted, bytearray())
        # str/bytes helper inputs also round-trip.
        envelope_str = encrypt_secret('synthetic-str-secret')
        self.assertEqual(bytes(decrypt_secret(envelope_str)), b'synthetic-str-secret')
        envelope_bytes = encrypt_secret(b'synthetic-bytes-secret')
        self.assertEqual(bytes(decrypt_secret(envelope_bytes)), b'synthetic-bytes-secret')

    def test_missing_or_invalid_master_key_fails_closed_and_scrubs_input(self) -> None:
        secret = b'synthetic-key-missing-secret'
        os.environ.pop(MASTER_KEY_ENV, None)
        buffer = bytearray(secret)
        with self.assertRaises(LocalCustodyError) as caught:
            encrypt_secret(buffer)
        self.assertEqual(caught.exception.code, 'llm_encryption_key_unavailable')
        self.assertEqual(caught.exception.status_code, 503)
        self.assertEqual(buffer, bytearray())
        self.assertNotIn(secret.decode(), str(caught.exception))
        self.assertNotIn(secret.decode(), repr(caught.exception))
        self.assertIsNone(caught.exception.__context__)
        self.assertIsNone(caught.exception.__cause__)

        for bad_key in ('', 'not-a-fernet-key', 'x' * 44, self.key[:-1]):
            os.environ[MASTER_KEY_ENV] = bad_key
            buffer = bytearray(secret)
            with self.subTest(bad_key=bad_key):
                with self.assertRaises(LocalCustodyError) as caught:
                    encrypt_secret(buffer)
                self.assertEqual(caught.exception.code, 'llm_encryption_key_unavailable')
                self.assertEqual(caught.exception.status_code, 503)
                self.assertEqual(buffer, bytearray())

        os.environ[MASTER_KEY_ENV] = self.key
        envelope = self.encrypt_fixture(secret)
        os.environ.pop(MASTER_KEY_ENV, None)
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret(envelope)
        self.assertEqual(caught.exception.code, 'llm_encryption_key_unavailable')
        self.assertEqual(caught.exception.status_code, 503)

    def test_tamper_wrong_key_and_malformed_envelopes_are_rejected(self) -> None:
        envelope = self.encrypt_fixture(b'synthetic-tamper-secret')
        os.environ[MASTER_KEY_ENV] = self.other_key
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret(envelope)
        self.assertEqual(caught.exception.code, 'llm_credential_unreadable')
        self.assertEqual(caught.exception.status_code, 503)
        self.assertNotIn('synthetic-tamper-secret', str(caught.exception))

        os.environ[MASTER_KEY_ENV] = self.key
        cipher = envelope.ciphertext
        tampered_char = 'A' if cipher[-1] != 'A' else 'B'
        variants = [
            replace(envelope, ciphertext=cipher[:-1] + tampered_char),
            replace(envelope, key_id='sha256:' + '0' * 16),
            replace(envelope, version=envelope.version + 1),
            replace(envelope, ciphertext='not-encrypted'),
            replace(envelope, updated_at='not-a-timestamp'),
        ]
        for variant in variants:
            with self.subTest(variant=repr(variant)):
                with self.assertRaises(LocalCustodyError) as caught:
                    decrypt_secret(variant)
                self.assertIn(
                    caught.exception.code,
                    {'llm_credential_unreadable', 'llm_custody_invalid'},
                )
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret('not-an-envelope')  # type: ignore[arg-type]
        self.assertEqual(caught.exception.code, 'llm_credential_unreadable')

    def test_rotation_rekey_with_previous_key_environment(self) -> None:
        old_envelope = self.encrypt_fixture(b'synthetic-rotation-secret')
        os.environ[MASTER_KEY_ENV] = self.other_key
        self.assertTrue(needs_key_rotation(old_envelope))
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret(old_envelope)
        self.assertEqual(caught.exception.code, 'llm_credential_unreadable')

        os.environ[PREVIOUS_MASTER_KEY_ENV] = self.key
        rotated = rotate_secret(old_envelope, updated_at='2026-12-29T01:02:03Z')
        self.assertNotEqual(rotated.key_id, old_envelope.key_id)
        self.assertEqual(rotated.version, 2)
        self.assertEqual(rotated.updated_at, '2026-12-29T01:02:03Z')
        self.assertFalse(needs_key_rotation(rotated))
        self.assertEqual(bytes(decrypt_secret(rotated)), b'synthetic-rotation-secret')
        self.assertEqual(bytes(decrypt_secret(old_envelope)), b'synthetic-rotation-secret')

        os.environ.pop(PREVIOUS_MASTER_KEY_ENV, None)
        self.assertEqual(bytes(decrypt_secret(rotated)), b'synthetic-rotation-secret')
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret(old_envelope)
        self.assertEqual(caught.exception.code, 'llm_credential_unreadable')

        os.environ[PREVIOUS_MASTER_KEY_ENV] = 'malformed-previous-key'
        with self.assertRaises(LocalCustodyError) as caught:
            decrypt_secret(old_envelope)
        self.assertEqual(caught.exception.code, 'llm_encryption_key_unavailable')

    def test_file_persistence_atomic_write_0600_and_symlink_permissions(self) -> None:
        directory = pathlib.Path(self.tmp.name)
        path = directory / 'llm-secret.json'
        envelope = self.encrypt_fixture(b'synthetic-file-secret')

        save_encrypted_secret(path, envelope)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), FILE_MODE)
        self.assertEqual(FILE_MODE, 0o600)
        self.assertEqual(sorted(p.name for p in directory.iterdir()), ['llm-secret.json'])
        loaded = load_encrypted_secret(path)
        self.assertEqual(loaded, envelope)
        self.assertEqual(bytes(decrypt_secret(loaded)), b'synthetic-file-secret')

        # Overwrites are atomic and retain 0600; temp file is owner-only before replace.
        second = self.encrypt_fixture(b'synthetic-file-secret-two')
        original_replace = os.replace
        seen = {}

        def observing_replace(src, dst):
            seen['mode'] = stat.S_IMODE(os.stat(src).st_mode)
            seen['same_dir'] = os.path.dirname(src) == os.path.dirname(dst)
            original_replace(src, dst)

        with patch('app.llm.local_custody.os.replace', side_effect=observing_replace):
            save_encrypted_secret(path, second)
        self.assertEqual(seen['mode'], 0o600)
        self.assertTrue(seen['same_dir'])
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(load_encrypted_secret(path), second)
        self.assertEqual(sorted(p.name for p in directory.iterdir()), ['llm-secret.json'])

        # Failed replace cleans up the temp file and preserves the prior secret.
        third = self.encrypt_fixture(b'synthetic-file-secret-three')
        with patch('app.llm.local_custody.os.replace', side_effect=OSError('synthetic failure')):
            with self.assertRaises(LocalCustodyError) as caught:
                save_encrypted_secret(path, third)
        self.assertEqual(caught.exception.code, 'llm_custody_io_error')
        self.assertEqual(load_encrypted_secret(path), second)
        self.assertEqual(sorted(p.name for p in directory.iterdir()), ['llm-secret.json'])

        # Group/world-readable and non-exact modes fail closed on load.
        for mode in (0o644, 0o640, 0o660, 0o604, 0o400, 0o700):
            os.chmod(path, mode)
            with self.subTest(mode=oct(mode)):
                with self.assertRaises(LocalCustodyError) as caught:
                    load_encrypted_secret(path)
                self.assertEqual(caught.exception.code, 'llm_custody_file_insecure')
        os.chmod(path, 0o600)

        # Symlink targets are rejected on both load and save without touching the target.
        target = directory / 'real-secret.json'
        save_encrypted_secret(target, envelope)
        link = directory / 'linked-secret.json'
        os.symlink(target, link)
        with self.assertRaises(LocalCustodyError) as caught:
            load_encrypted_secret(link)
        self.assertEqual(caught.exception.code, 'llm_custody_file_insecure')
        replacement = self.encrypt_fixture(b'synthetic-symlink-replacement')
        with self.assertRaises(LocalCustodyError) as caught:
            save_encrypted_secret(link, replacement)
        self.assertEqual(caught.exception.code, 'llm_custody_file_insecure')
        self.assertEqual(load_encrypted_secret(target), envelope)
        broken = directory / 'broken-secret.json'
        os.symlink(directory / 'missing.json', broken)
        with self.assertRaises(LocalCustodyError):
            load_encrypted_secret(broken)
        with self.assertRaises(LocalCustodyError):
            save_encrypted_secret(broken, replacement)

        # Non-regular paths, malformed JSON and extra/missing fields fail closed.
        with self.assertRaises(LocalCustodyError) as caught:
            load_encrypted_secret(directory)
        self.assertEqual(caught.exception.code, 'llm_custody_file_insecure')
        bad_json = directory / 'bad.json'
        bad_json.write_text('{not json', encoding='utf-8')
        os.chmod(bad_json, 0o600)
        with self.assertRaises(LocalCustodyError) as caught:
            load_encrypted_secret(bad_json)
        self.assertEqual(caught.exception.code, 'llm_custody_file_invalid')
        extra = directory / 'extra.json'
        payload = envelope.to_storage_dict()
        payload['extra'] = 'value'
        extra.write_text(json.dumps(payload), encoding='utf-8')
        os.chmod(extra, 0o600)
        with self.assertRaises(LocalCustodyError) as caught:
            load_encrypted_secret(extra)
        self.assertEqual(caught.exception.code, 'llm_custody_file_invalid')
        missing = directory / 'missing-field.json'
        missing.write_text(json.dumps({'key_id': envelope.key_id}), encoding='utf-8')
        os.chmod(missing, 0o600)
        with self.assertRaises(LocalCustodyError) as caught:
            load_encrypted_secret(missing)
        self.assertEqual(caught.exception.code, 'llm_custody_file_invalid')

    def test_bytearray_is_scrubbed_on_success_and_failure(self) -> None:
        success = bytearray(b'synthetic-scrub-success')
        encrypt_secret(success)
        self.assertEqual(success, bytearray())
        self.assertEqual(len(success), 0)

        too_long = bytearray(b'x' * 8193)
        with self.assertRaises(LocalCustodyError) as caught:
            encrypt_secret(too_long)
        self.assertEqual(caught.exception.code, 'llm_custody_invalid')
        self.assertEqual(too_long, bytearray())

        empty = bytearray()
        with self.assertRaises(LocalCustodyError):
            encrypt_secret(empty)
        self.assertEqual(empty, bytearray())

        os.environ.pop(MASTER_KEY_ENV, None)
        missing_key = bytearray(b'synthetic-scrub-missing-key')
        with self.assertRaises(LocalCustodyError):
            encrypt_secret(missing_key)
        self.assertEqual(missing_key, bytearray())

        with self.assertRaises(LocalCustodyError):
            encrypt_secret({'not': 'bytes'})  # type: ignore[arg-type]

    def test_zero_plaintext_leakage_in_repr_str_dict_logs_and_errors(self) -> None:
        secret_text = 'synthetic-plaintext-never-leak-9f3c2a'
        secret = secret_text.encode('utf-8')
        envelope = self.encrypt_fixture(secret)
        metadata = envelope.metadata()
        public = envelope.to_public_dict()
        storage = envelope.to_storage_dict()
        config = self.external_config(encrypted_api_key=envelope)
        config_public = config.to_public_dict()

        self.assertNotIn(secret_text, repr(envelope))
        self.assertNotIn(secret_text, str(envelope))
        self.assertNotIn(secret_text, repr(metadata))
        self.assertNotIn(secret_text, str(metadata))
        self.assertNotIn(secret_text, json.dumps(public, sort_keys=True))
        self.assertNotIn(secret_text, json.dumps(storage, sort_keys=True))
        self.assertNotIn(secret_text, repr(config))
        self.assertNotIn(secret_text, str(config))
        self.assertNotIn(secret_text, json.dumps(config_public, sort_keys=True))
        self.assertNotIn(secret_text, str(vars(envelope)))
        # Ciphertext is omitted from public/repr surfaces too.
        self.assertNotIn(envelope.ciphertext, repr(envelope))
        self.assertNotIn(envelope.ciphertext, str(envelope))
        self.assertNotIn(envelope.ciphertext, json.dumps(public, sort_keys=True))
        self.assertNotIn(envelope.ciphertext, json.dumps(config_public, sort_keys=True))

        log_stream = io.StringIO()
        handler = logging.StreamHandler(log_stream)
        root = logging.getLogger()
        root.addHandler(handler)
        try:
            os.environ[MASTER_KEY_ENV] = self.other_key
            with self.assertRaises(LocalCustodyError) as wrong_key:
                decrypt_secret(envelope)
            os.environ.pop(MASTER_KEY_ENV, None)
            with self.assertRaises(LocalCustodyError) as missing_key:
                encrypt_secret(bytearray(secret))
            os.environ[MASTER_KEY_ENV] = self.key
            with self.assertRaises(SecurityError) as config_error:
                self.external_config(
                    base_url='http://127.0.0.1/v1',
                    encrypted_api_key=envelope,
                ).validate()
        finally:
            root.removeHandler(handler)
        for error in (wrong_key.exception, missing_key.exception, config_error.exception):
            self.assertNotIn(secret_text, str(error))
            self.assertNotIn(secret_text, repr(error))
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
        self.assertNotIn(secret_text, log_stream.getvalue())

        # Mutable bytearray failure still scrubs even with secret-bearing active context.
        try:
            raise ValueError('outer-' + secret_text)
        except ValueError:
            leaking = bytearray(secret)
            os.environ.pop(MASTER_KEY_ENV, None)
            try:
                with self.assertRaises(LocalCustodyError) as caught:
                    encrypt_secret(leaking)
                self.assertEqual(leaking, bytearray())
                self.assertIsNone(caught.exception.__context__)
                self.assertIsNone(caught.exception.__cause__)
                self.assertNotIn(secret_text, str(caught.exception))
            finally:
                os.environ[MASTER_KEY_ENV] = self.key


class EmbeddingConfigTests(_LocalCustodyBase):
    def test_default_minilm_config_is_strict_and_default_disabled(self) -> None:
        config = EmbeddingConfig()
        self.assertEqual(config.backend, MINILM_BACKEND)
        self.assertEqual(config.provider, 'minilm')
        self.assertEqual(config.model, MINILM_MODEL)
        self.assertEqual(config.dimension, MINILM_DIMENSION)
        self.assertEqual(config.base_url, '')
        self.assertIsNone(config.encrypted_api_key)
        self.assertIs(config.external_enabled, False)
        self.assertIs(config.allow_loopback, False)
        self.assertIs(LIVE_EMBEDDING_HTTP_ENABLED, False)
        config.validate()
        public = config.to_public_dict()
        self.assertEqual(public['backend'], 'minilm')
        self.assertEqual(public['model'], MINILM_MODEL)
        self.assertEqual(public['dimension'], 384)
        self.assertIs(public['external_enabled'], False)
        self.assertIsNone(public['encrypted_api_key'])
        self.assertNotIn('ciphertext', json.dumps(public))

        invalid_changes = [
            dict(backend='unknown'),
            dict(external_enabled=True),
            dict(provider='other'),
            dict(model='other-model'),
            dict(dimension=768),
            dict(dimension=True),
            dict(base_url='https://router.invalid/v1'),
            dict(encrypted_api_key=self.encrypt_fixture()),
            dict(allow_loopback=True),
        ]
        for changes in invalid_changes:
            with self.subTest(changes=tuple(changes)):
                with self.assertRaises(SecurityError):
                    replace(config, **changes).validate()

    def test_external_disabled_fail_closed_and_missing_fields_rejected(self) -> None:
        valid = self.external_config()
        valid.validate()
        public = valid.to_public_dict()
        self.assertEqual(public['backend'], EXTERNAL_BACKEND)
        self.assertIs(public['external_enabled'], True)
        self.assertEqual(public['encrypted_api_key'], valid.encrypted_api_key.metadata().to_public_dict())
        serialized = json.dumps(public, sort_keys=True)
        self.assertNotIn(valid.encrypted_api_key.ciphertext, serialized)
        self.assertNotIn('synthetic-secret-value', serialized)

        disabled = self.external_config(external_enabled=False)
        with self.assertRaises(SecurityError) as caught:
            disabled.validate()
        self.assertEqual(caught.exception.code, 'configuration')
        with self.assertRaises(SecurityError):
            self.external_config(external_enabled=None).validate()

        for model in ('', None, 'bad model with space', 'x' * 129):
            with self.subTest(model=model):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(model=model).validate()
                self.assertEqual(caught.exception.code, 'configuration')

        for dimension in (0, -1, None, True, 16385, '384'):
            with self.subTest(dimension=dimension):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(dimension=dimension).validate()
                self.assertEqual(caught.exception.code, 'dimension')

        for key in (None, 'plaintext-api-key-not-a-custody-envelope'):
            with self.subTest(key=key):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(encrypted_api_key=key).validate()
                self.assertEqual(caught.exception.code, 'custody')
                self.assertNotIn('plaintext-api-key', str(caught.exception))

        for provider in ('', 'MINILM', 'minilm', 'bad provider', 'x'):
            with self.subTest(provider=provider):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(provider=provider).validate()
                self.assertEqual(caught.exception.code, 'configuration')

        with self.assertRaises(SecurityError) as caught:
            self.external_config(base_url='').validate()
        self.assertEqual(caught.exception.code, 'allowlist')

    def test_external_requires_explicit_model_and_dimension_and_accepts_384(self) -> None:
        key = self.encrypt_fixture()
        without_model = EmbeddingConfig(
            backend=EXTERNAL_BACKEND,
            provider='iamrouter',
            base_url='https://router.invalid/v1',
            encrypted_api_key=key,
            dimension=1024,
            external_enabled=True,
        )
        self.assertIsNone(without_model.model)
        with self.assertRaises(SecurityError) as caught:
            without_model.validate()
        self.assertEqual(caught.exception.code, 'configuration')

        without_dimension = EmbeddingConfig(
            backend=EXTERNAL_BACKEND,
            provider='iamrouter',
            base_url='https://router.invalid/v1',
            model='synthetic-embedding-model',
            encrypted_api_key=key,
            external_enabled=True,
        )
        self.assertIsNone(without_dimension.dimension)
        with self.assertRaises(SecurityError) as caught:
            without_dimension.validate()
        self.assertEqual(caught.exception.code, 'dimension')

        explicit_384 = EmbeddingConfig(
            backend=EXTERNAL_BACKEND,
            provider='iamrouter',
            base_url='https://router.invalid/v1',
            model='synthetic-embedding-model',
            encrypted_api_key=key,
            dimension=MINILM_DIMENSION,
            external_enabled=True,
        )
        self.assertEqual(explicit_384.dimension, 384)
        explicit_384.validate()
        self.assertEqual(explicit_384.to_public_dict()['dimension'], 384)

        minilm_with_explicit_none = EmbeddingConfig(
            backend=MINILM_BACKEND,
            model=None,
            dimension=None,
        )
        self.assertEqual(minilm_with_explicit_none.model, MINILM_MODEL)
        self.assertEqual(minilm_with_explicit_none.dimension, MINILM_DIMENSION)
        minilm_with_explicit_none.validate()

    def test_repr_and_str_omit_raw_base_url_userinfo_and_api_key(self) -> None:
        userinfo_url = 'https://user:super-secret-pass@router.invalid/v1'
        query_key_url = 'https://router.invalid/v1?api_key=sk-query-secret-98765'
        rejected = [
            (self.external_config(base_url=userinfo_url), userinfo_url, 'super-secret-pass'),
            (self.external_config(base_url=query_key_url), query_key_url, 'sk-query-secret-98765'),
        ]
        for config, raw_url, secret in rejected:
            with self.assertRaises(SecurityError):
                config.validate()
            for rendered in (repr(config), str(config)):
                self.assertNotIn(raw_url, rendered)
                self.assertNotIn('router.invalid', rendered)
                self.assertNotIn('https://', rendered)
                self.assertNotIn(secret, rendered)
                self.assertNotIn('user:', rendered)
                self.assertNotIn('api_key=', rendered)
                self.assertNotIn('synthetic-secret-value', rendered)

        valid = self.external_config()
        plaintext = 'synthetic-secret-value'
        for rendered in (repr(valid), str(valid)):
            self.assertNotIn(valid.base_url, rendered)
            self.assertNotIn('router.invalid', rendered)
            self.assertNotIn('https://', rendered)
            self.assertNotIn(plaintext, rendered)
            self.assertNotIn(valid.encrypted_api_key.ciphertext, rendered)
            self.assertNotIn('api_key', rendered)
            self.assertIn('base_url_present=True', rendered)

    def test_external_url_ssrf_http_loopback_and_canonical_rules(self) -> None:
        accepted_public = [
            'https://router.invalid/v1',
            'https://router.invalid',
            'https://router.invalid:8443/v1',
            'https://router.invalid:443/v1',
        ]
        for url in accepted_public:
            with self.subTest(accepted=url):
                self.external_config(base_url=url).validate()

        rejected_allowlist = [
            'http://router.invalid/v1',
            'ftp://router.invalid/v1',
            'router.invalid/v1',
            'https://user:pass@router.invalid/v1',
            'https://user@router.invalid/v1',
            'https://router.invalid/v1?api_key=1',
            'https://router.invalid/v1#fragment',
            'https://router.invalid/v1\\path',
            'https://router.invalid/v1 ',
            'https://router.invalid/',
            'https://router.invalid/v2',
            'https://router.invalid/v1/v1',
            'https://Router.invalid/v1',
            'https://router.invalid:0443/v1',
            'https://router.invalid:99999/v1',
            'https://router.invalid:notaport/v1',
            '',
        ]
        for url in rejected_allowlist:
            with self.subTest(rejected_allowlist=url):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(base_url=url).validate()
                self.assertEqual(caught.exception.code, 'allowlist')

        rejected_ssrf = [
            'https://localhost/v1',
            'https://localhost:8443/v1',
            'https://127.0.0.1/v1',
            'https://127.0.0.2:8443/v1',
            'https://[::1]/v1',
            'https://10.0.0.1/v1',
            'https://192.168.1.10/v1',
            'https://169.254.169.254/v1',
            'https://8.8.8.8/v1',
            'https://2130706433/v1',
            'https://0177.0.0.1/v1',
            'https://0x7f000001/v1',
            'https://foo.localhost/v1',
        ]
        for url in rejected_ssrf:
            with self.subTest(rejected_ssrf=url):
                with self.assertRaises(SecurityError) as caught:
                    self.external_config(base_url=url, allow_loopback=False).validate()
                self.assertEqual(caught.exception.code, 'ssrf')

        accepted_loopback = [
            'https://localhost/v1',
            'https://localhost:8443/v1',
            'https://127.0.0.1/v1',
            'https://127.0.0.2:8443/v1',
            'https://[::1]/v1',
            'https://[::1]:8443/v1',
        ]
        for url in accepted_loopback:
            with self.subTest(accepted_loopback=url):
                self.external_config(base_url=url, allow_loopback=True).validate()

        for url in (
            'http://localhost/v1',
            'https://10.0.0.1/v1',
            'https://192.168.1.10/v1',
            'https://169.254.169.254/v1',
            'https://[::ffff:127.0.0.1]/v1',
            'https://[:::1]/v1',
        ):
            with self.subTest(loopback_still_rejected=url):
                with self.assertRaises(SecurityError):
                    self.external_config(base_url=url, allow_loopback=True).validate()

    def test_generation_switch_compatibility_rejects_mixed_model_and_dimension(self) -> None:
        minilm = EmbeddingConfig()
        local_fingerprint = (
            MINILM_MODEL
            + ':fastembed0.10.0:tokenizers0.23.3:onnxruntime1.32.0:numpy2.5.5'
            + ':dim384:cpu:batch32:threads2:unprefixed:assets-v2:sha256:'
            + 'a' * 64
        )
        result = check_generation_compatibility(minilm, local_fingerprint)
        self.assertIsInstance(result, GenerationCompatibility)
        self.assertTrue(result.compatible)
        self.assertFalse(result.requires_new_generation)
        self.assertEqual(result.reason, 'compatible')

        for fingerprint in (
            MINILM_MODEL + ':fastembed0.10.0:dim768:cpu:batch32',
            'sentence-transformers/other-model:fastembed0.10.0:dim384:cpu:batch32',
            'backend=external_api;model=synthetic-embedding-model;dimension=384',
        ):
            with self.subTest(fingerprint=fingerprint):
                mismatch = check_generation_compatibility(minilm, fingerprint)
                self.assertFalse(mismatch.compatible)
                self.assertTrue(mismatch.requires_new_generation)
                self.assertEqual(mismatch.reason, 'generation_switch_required')

        external = self.external_config()
        descriptor = embedding_generation_fingerprint(external)
        self.assertEqual(
            descriptor,
            'backend=external_api;model=synthetic-embedding-model;dimension=1024',
        )
        matching = check_generation_compatibility(external, descriptor)
        self.assertTrue(matching.compatible)
        self.assertFalse(matching.requires_new_generation)
        self.assertEqual(matching.reason, 'compatible')

        for changed in (
            replace(external, model='other-embedding-model'),
            replace(external, dimension=1536),
        ):
            mismatch = check_generation_compatibility(
                changed,
                descriptor,
            )
            self.assertFalse(mismatch.compatible)
            self.assertTrue(mismatch.requires_new_generation)
            self.assertEqual(mismatch.reason, 'generation_switch_required')
            reverse = check_generation_compatibility(
                external,
                f'backend=external_api;model={changed.model};dimension={changed.dimension}',
            )
            self.assertFalse(reverse.compatible)
            self.assertTrue(reverse.requires_new_generation)

        minilm_against_external = check_generation_compatibility(minilm, descriptor)
        self.assertFalse(minilm_against_external.compatible)
        self.assertTrue(minilm_against_external.requires_new_generation)
        self.assertFalse(check_generation_compatibility(external, local_fingerprint).compatible)

        for empty in (None, '', 'none', 'uninitialized'):
            with self.subTest(empty=empty):
                fresh = check_generation_compatibility(minilm, empty)
                self.assertTrue(fresh.compatible)
                self.assertFalse(fresh.requires_new_generation)
                self.assertEqual(fresh.reason, 'no_active_generation')
        with self.assertRaises(SecurityError):
            check_generation_compatibility(minilm, 123)  # type: ignore[arg-type]

    def test_iamrouter_request_builder_is_pure_default_off_and_pinned_boundary(self) -> None:
        secret_text = 'synthetic-build-only-api-key-c41f'
        envelope = self.encrypt_fixture(secret_text.encode())
        config = self.external_config(encrypted_api_key=envelope)
        approval_id = str(uuid4())
        request = build_embedding_request(
            config,
            texts=['first synthetic text', 'second synthetic text'],
            approval_id=approval_id,
        )
        self.assertEqual(
            request.endpoint_url,
            'https://router.invalid/v1/embeddings',
        )
        self.assertEqual(request.method, 'POST')
        self.assertEqual(request.payload, {
            'model': 'synthetic-embedding-model',
            'input': ['first synthetic text', 'second synthetic text'],
        })
        self.assertEqual(request.expected_dimension, 1024)
        self.assertEqual(request.approval_id, approval_id)
        self.assertIs(request.endpoint_rule is not None, True)
        self.assertEqual(request.endpoint_rule.allowed_paths, frozenset({ENDPOINT_PATH}))
        request.endpoint_rule.validate()
        self.assertTrue(request.requires_pinned_https)
        self.assertFalse(request.live_http_enabled)
        self.assertFalse(request.allow_loopback_owner_local)
        self.assertEqual(request.credential_metadata, envelope.metadata().to_public_dict())
        for surface in (repr(request), str(request), json.dumps(request.credential_metadata)):
            self.assertNotIn(secret_text, surface)
            self.assertNotIn(envelope.ciphertext, surface)
        self.assertNotIn('first synthetic text', repr(request))

        loopback = self.external_config(base_url='https://127.0.0.1:8443/v1', allow_loopback=True)
        loopback_request = build_embedding_request(
            loopback,
            texts=['loopback text'],
            approval_id=approval_id,
        )
        self.assertEqual(
            loopback_request.endpoint_url,
            'https://127.0.0.1:8443/v1/embeddings',
        )
        self.assertIsNone(loopback_request.endpoint_rule)
        self.assertTrue(loopback_request.allow_loopback_owner_local)
        self.assertFalse(loopback_request.live_http_enabled)

        for config_value in (EmbeddingConfig(), self.external_config(external_enabled=False)):
            with self.subTest(config=config_value):
                with self.assertRaises(SecurityError):
                    build_embedding_request(
                        config_value,
                        texts=['text'],
                        approval_id=approval_id,
                    )
        for bad_approval in ('', 'not-a-uuid', None):
            with self.subTest(bad_approval=bad_approval):
                with self.assertRaises(SecurityError):
                    build_embedding_request(config, texts=['text'], approval_id=bad_approval)
        for bad_texts in (
            [],
            'not-a-list',
            b'not-a-list',
            ['ok', 3],
            ['x'] * (MAX_EMBEDDING_INPUTS + 1),
            ['x' * (4 * 1024 * 1024 + 1)],
        ):
            with self.subTest(bad_texts=type(bad_texts).__name__):
                with self.assertRaises(SecurityError):
                    build_embedding_request(config, texts=bad_texts, approval_id=approval_id)

    def test_modules_have_no_live_network_imports(self) -> None:
        root = pathlib.Path(__file__).resolve().parent.parent
        embedding_source = (root / 'app' / 'llm' / 'embedding_config.py').read_text(encoding='utf-8')
        custody_source = (root / 'app' / 'llm' / 'local_custody.py').read_text(encoding='utf-8')
        forbidden = {
            'socket', 'ssl', 'httpx', 'requests', 'http', 'urllib.request',
            'aiohttp', 'fastapi', 'starlette', 'psycopg', 'boto3', 'neo4j',
            'app.agent_api', 'app.infra', 'app.store',
        }
        for label, source in (('embedding', embedding_source), ('custody', custody_source)):
            for node in ast.walk(ast.parse(source)):
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom):
                    names = [node.module or '']
                else:
                    continue
                for name in names:
                    forbidden_match = set(name.split('.')) & forbidden
                    if label == 'embedding':
                        self.assertFalse(forbidden_match, (label, name))
                    else:
                        # local_custody may import stdlib os/tempfile; never network/HTTP.
                        self.assertFalse(
                            forbidden_match - {'os'},
                            (label, name),
                        )
        self.assertNotIn('GRAPHSTEAD_LLM_KEY', custody_source.replace(MASTER_KEY_ENV, ''))
        self.assertIn(f"MASTER_KEY_ENV = '{MASTER_KEY_ENV}'", custody_source)
        self.assertIn(f"PREVIOUS_MASTER_KEY_ENV = '{PREVIOUS_MASTER_KEY_ENV}'", custody_source)
        self.assertIn(f'ENVELOPE_FORMAT_VERSION = {ENVELOPE_FORMAT_VERSION}', custody_source)


if __name__ == '__main__':
    unittest.main()
