"""Pure unit and adversarial tests for A2 security and secret-custody contracts.

Zero live network, DNS, socket, Docker, database, or provider calls.
All KMS and DNS collaborators are local synthetic in-memory test doubles.
"""
from __future__ import annotations

import ast
import hashlib
import io
import logging
import math
import pathlib
import traceback
import unittest
from uuid import uuid4

from app.llm.security import (
    AuditRecord,
    BoundedPlaintext,
    ConnectorSlot,
    EgressGate,
    EgressRequest,
    EndpointAllowlist,
    EndpointRule,
    InstanceDestinationApproval,
    JEV_CHOICE_CONTRACT,
    ProviderCapability,
    ProviderCapabilityProfile,
    ProviderDialect,
    REDACTED,
    RedactingLogFilter,
    SecretCustodyService,
    SecretMetadata,
    SecurityError,
    SlotState,
    SourceEgressConsent,
    SourceRef,
    WorkspaceSlotConfig,
    WrapResult,
    default_slot_states,
    redact_text,
    redact_value,
    reject_redirect,
    sanitize_health_output,
    validate_custody_separation,
    validate_embedding_vector,
    validate_jev_choice_request,
    validate_jev_choice_response,
    validate_key_id,
    validate_provider_contract,
    validate_resolved_ip,
)


class _HandleTableFakeKms:
    """Synthetic in-memory handle-table mock for EnvelopeKmsPort (ZERO crypto)."""

    def __init__(self) -> None:
        self._handles: dict[bytes, tuple[str, dict[str, str], bytes]] = {}
        self.revoked_calls: list[tuple[str, str, int]] = []
        self.fail_on: dict[str, BaseException] = {}
        self._counter = 0

    def wrap(self, *, plaintext: bytearray, key_id: str, aad: dict[str, str]) -> WrapResult:
        if 'wrap' in self.fail_on:
            raise self.fail_on['wrap']
        self._counter += 1
        handle = f'opaque-handle-{self._counter}'.encode('ascii')
        self._handles[handle] = (key_id, dict(aad), bytes(plaintext))
        return WrapResult(ciphertext=handle, key_id=key_id)

    def unwrap(self, *, ciphertext: bytes, key_id: str, aad: dict[str, str]) -> bytearray:
        if 'unwrap' in self.fail_on:
            raise self.fail_on['unwrap']
        entry = self._handles.get(ciphertext)
        if entry is None:
            raise KeyError('unknown opaque handle')
        stored_key_id, stored_aad, raw = entry
        if stored_key_id != key_id or stored_aad != dict(aad):
            raise ValueError('key_id or AAD mismatch')
        return bytearray(raw)

    def rotate(
        self,
        *,
        ciphertext: bytes,
        old_key_id: str,
        new_key_id: str,
        aad: dict[str, str],
    ) -> WrapResult:
        if 'rotate' in self.fail_on:
            raise self.fail_on['rotate']
        entry = self._handles.get(ciphertext)
        if entry is None:
            raise KeyError('unknown opaque handle')
        stored_key_id, stored_aad, raw = entry
        if stored_key_id != old_key_id or stored_aad != dict(aad):
            raise ValueError('old key_id or AAD mismatch')
        self._counter += 1
        new_handle = f'opaque-handle-{self._counter}'.encode('ascii')
        self._handles[new_handle] = (new_key_id, dict(aad), raw)
        return WrapResult(ciphertext=new_handle, key_id=new_key_id)

    def revoke(self, *, secret_id: str, key_id: str, version: int) -> None:
        if 'revoke' in self.fail_on:
            raise self.fail_on['revoke']
        self.revoked_calls.append((secret_id, key_id, version))


class SecurityBoundaryPurityTests(unittest.TestCase):
    def test_security_module_has_no_network_os_db_or_crypto_imports(self):
        root = pathlib.Path(__file__).resolve().parent.parent
        source = (root / 'app' / 'llm' / 'security.py').read_text(encoding='utf-8')
        forbidden = {
            'socket', 'ssl', 'httpx', 'requests', 'http', 'urllib3', 'os',
            'subprocess', 'fastapi', 'starlette', 'store', 'infra', 'psycopg',
            'boto3', 'neo4j', 'cryptography', 'jev', 'agent_api', 'main',
        }
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or '']
            else:
                continue
            for name in names:
                self.assertNotEqual(name, 'urllib.request')
                self.assertFalse(set(name.split('.')) & forbidden, f'Forbidden import: {name}')


class EndpointAllowlistAndSsrfTests(unittest.TestCase):
    def setUp(self):
        self.approval_id = str(uuid4())
        self.rule = EndpointRule(
            approval_id=self.approval_id,
            host='router.invalid',
            port=443,
            allowed_paths=frozenset({'/v1/chat/completions', '/v1/embeddings'}),
        )
        self.allowlist = EndpointAllowlist([self.rule])

    def test_valid_public_ipv4_and_ipv6_endpoints_pass(self):
        validated = self.allowlist.validate_url(
            'https://router.invalid/v1/chat/completions',
            approval_id=self.approval_id,
            resolver=lambda host, port: ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'],
        )
        self.assertEqual(validated.host, 'router.invalid')
        self.assertEqual(validated.port, 443)
        self.assertEqual(validated.resolved_ips, ('93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'))
        self.assertEqual(validated.verify_peer_ip('93.184.216.34'), '93.184.216.34')

        # Explicit canonical :443 also matches port=443.
        explicit = self.allowlist.validate_url(
            'https://router.invalid:443/v1/embeddings',
            approval_id=self.approval_id,
            resolver=lambda host, port: ['93.184.216.34'],
        )
        self.assertEqual(explicit.port, 443)
        self.assertEqual(explicit.path, '/v1/embeddings')

    def test_ssrf_blocks_private_loopback_link_local_metadata_multicast_unspecified_and_mapped_ipv6(self):
        blocked_ips = [
            # RFC1918 private (blocked by default)
            '10.0.0.1',
            '10.255.255.254',
            '172.16.0.1',
            '172.31.255.254',
            '192.168.1.1',
            # IPv6 Unique Local Address (ULA)
            'fc00::1',
            'fd12:3456:789a::1',
            # Loopback
            '127.0.0.1',
            '127.0.0.2',
            '127.255.255.254',
            '::1',
            # Link-local & cloud metadata
            '169.254.0.1',
            '169.254.169.254',
            '169.254.170.2',
            '100.100.100.200',
            'fe80::1',
            'fe80::1%eth0',
            'fd00:ec2::254',
            # Multicast & unspecified & reserved & CGNAT & documentation
            '224.0.0.1',
            'ff02::1',
            '0.0.0.0',
            '0.1.2.3',
            '::',
            '100.64.0.1',
            '192.0.2.1',
            '198.18.0.1',
            '240.0.0.1',
            '255.255.255.255',
            '2001:db8::1',
            # IPv4-mapped IPv6 bypasses (both unsafe and public mapped!)
            '::ffff:127.0.0.1',
            '::ffff:169.254.169.254',
            '::ffff:10.0.0.1',
            '::ffff:7f00:1',
            '0:0:0:0:0:ffff:a9fe:a9fe',
            '::ffff:93.184.216.34',
            # Tunneling / translation / deprecated IPv4-compatible IPv6
            '::127.0.0.1',
            '64:ff9b::169.254.169.254',
            '64:ff9b:1::10.0.0.1',
            '2002:a9fe:a9fe::1',
            '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
            # Alternate / malformed encodings
            '0177.0.0.1',
            '2130706433',
            '0x7f000001',
            '127.1',
            '[93.184.216.34]',
            '10.0.0.0/8',
        ]
        for ip in blocked_ips:
            with self.subTest(ip=ip):
                with self.assertRaises(SecurityError) as caught:
                    validate_resolved_ip(ip)
                self.assertEqual(caught.exception.code, 'ssrf')
                with self.assertRaises(SecurityError) as url_caught:
                    self.allowlist.validate_url(
                        'https://router.invalid/v1/chat/completions',
                        approval_id=self.approval_id,
                        resolver=lambda host, port, target=ip: [target],
                    )
                self.assertEqual(url_caught.exception.code, 'ssrf')

    def test_mixed_multi_record_dns_and_rebinding_fail_closed(self):
        # One public + one metadata IP must fail the entire validation.
        with self.assertRaises(SecurityError) as caught:
            self.allowlist.validate_url(
                'https://router.invalid/v1/chat/completions',
                approval_id=self.approval_id,
                resolver=lambda host, port: ['93.184.216.34', '169.254.169.254'],
            )
        self.assertEqual(caught.exception.code, 'ssrf')

        # Empty or bare-string resolver result fails closed.
        for bad_return in ([], '93.184.216.34', b'93.184.216.34', None):
            with self.subTest(bad_return=bad_return), self.assertRaises(SecurityError) as caught:
                self.allowlist.validate_url(
                    'https://router.invalid/v1/chat/completions',
                    approval_id=self.approval_id,
                    resolver=lambda host, port, rv=bad_return: rv,
                )
            self.assertEqual(caught.exception.code, 'ssrf')

        # Connection-time rebinding guard rejects an unexpected connected peer IP.
        validated = self.allowlist.validate_url(
            'https://router.invalid/v1/chat/completions',
            approval_id=self.approval_id,
            resolver=lambda host, port: ['93.184.216.34'],
        )
        with self.assertRaises(SecurityError) as rebind:
            validated.verify_peer_ip('169.254.169.254')
        self.assertEqual(rebind.exception.code, 'ssrf')
        with self.assertRaises(SecurityError) as swapped:
            validated.verify_peer_ip('93.184.216.35')
        self.assertEqual(swapped.exception.code, 'ssrf')

    def test_explicit_approved_private_host_binding_is_exact_only(self):
        priv_id = str(uuid4())
        priv_rule = EndpointRule(
            approval_id=priv_id,
            host='internal-router.invalid',
            port=8443,
            approved_private_ips=frozenset({'10.20.30.40', 'fd12:3456:789a::40'}),
        )
        allowlist = EndpointAllowlist([priv_rule])
        ok = allowlist.validate_url(
            'https://internal-router.invalid:8443/v1/chat/completions',
            approval_id=priv_id,
            resolver=lambda host, port: ['10.20.30.40'],
        )
        self.assertEqual(ok.resolved_ips, ('10.20.30.40',))

        # Unapproved neighbor in the same subnet is blocked!
        with self.assertRaises(SecurityError) as neighbor:
            allowlist.validate_url(
                'https://internal-router.invalid:8443/v1/chat/completions',
                approval_id=priv_id,
                resolver=lambda host, port: ['10.20.30.41'],
            )
        self.assertEqual(neighbor.exception.code, 'ssrf')

        # Loopback, metadata, CIDR, link-local, or mapped IPv6 cannot be put into approved_private_ips.
        for forbidden_private in (
            '127.0.0.1',
            '169.254.169.254',
            'fe80::1',
            '0.0.0.0',
            '::1',
            '::ffff:10.20.30.40',
            '10.20.30.0/24',
            '93.184.216.34',
            'fd00:ec2::254',
        ):
            with self.subTest(forbidden_private=forbidden_private), self.assertRaises(SecurityError):
                EndpointAllowlist([
                    EndpointRule(
                        approval_id=str(uuid4()),
                        host='internal-router.invalid',
                        approved_private_ips=frozenset({forbidden_private}),
                    )
                ])

    def test_url_credentials_smuggling_scheme_port_host_path_and_proxy_rejected(self):
        bad_urls = [
            'http://router.invalid/v1/chat/completions',
            'file:///etc/passwd',
            'gopher://router.invalid/v1/chat/completions',
            'https://user:secret-pass@router.invalid/v1/chat/completions',
            'https://user@router.invalid/v1/chat/completions',
            'https://@router.invalid/v1/chat/completions',
            'https://router.invalid/v1/chat/completions?api_key=secret',
            'https://router.invalid/v1/chat/completions?',
            'https://router.invalid/v1/chat/completions#frag',
            'https://router.invalid/v1/chat/completions#',
            'https://router.invalid:8443/v1/chat/completions',
            'https://router.invalid:0443/v1/chat/completions',
            'https://router.invalid:/v1/chat/completions',
            'https://ROUTER.invalid/v1/chat/completions',
            'https://router.invalid./v1/chat/completions',
            'https://other.invalid/v1/chat/completions',
            'https://router.invalid/v1/other',
            'https://router.invalid/../v1/chat/completions',
            'https://router.invalid//v1/chat/completions',
            'https://router.invalid/v1/%63hat/completions',
            'https://router.invalid\\@evil.invalid/v1/chat/completions',
            'https://127.0.0.1/v1/chat/completions',
            'https://169.254.169.254/v1/chat/completions',
            'https://2130706433/v1/chat/completions',
            'https://0x7f000001/v1/chat/completions',
            'https://0177.0.0.1/v1/chat/completions',
            'https://127.1/v1/chat/completions',
            'https://[::1]/v1/chat/completions',
            'https://[::ffff:169.254.169.254]/v1/chat/completions',
            'https://router.invalid/v1/chat/completions\r\nX-Injected: 1',
        ]
        for url in bad_urls:
            with self.subTest(url=url), self.assertRaises(SecurityError) as caught:
                self.allowlist.validate_url(
                    url,
                    approval_id=self.approval_id,
                    resolver=lambda host, port: ['93.184.216.34'],
                )
            self.assertIn(caught.exception.code, {'allowlist', 'ssrf'})
            self.assertNotIn('secret-pass', str(caught.exception))

        # Unknown approval_id rejected.
        with self.assertRaises(SecurityError) as unknown:
            self.allowlist.validate_url(
                'https://router.invalid/v1/chat/completions',
                approval_id=str(uuid4()),
                resolver=lambda host, port: ['93.184.216.34'],
            )
        self.assertEqual(unknown.exception.code, 'allowlist')

        # Non-HTTPS rule, require_tls=False, trust_env=True, .localhost, or non-callable resolver rejected.
        with self.assertRaises(SecurityError) as lh_err:
            EndpointAllowlist([EndpointRule(approval_id=str(uuid4()), host='api.localhost')])
        self.assertEqual(lh_err.exception.code, 'ssrf')
        with self.assertRaises(SecurityError):
            EndpointAllowlist([EndpointRule(approval_id=str(uuid4()), host='router.invalid', scheme='http')])
        with self.assertRaises(SecurityError):
            EndpointAllowlist([EndpointRule(approval_id=str(uuid4()), host='router.invalid', require_tls=False)])
        with self.assertRaises(SecurityError):
            EndpointAllowlist([self.rule], trust_env=True)
        with self.assertRaises(SecurityError):
            self.allowlist.validate_url(
                'https://router.invalid/v1/chat/completions',
                approval_id=self.approval_id,
                resolver=None,  # type: ignore[arg-type]
            )

    def test_redirects_rejected_and_resolver_exceptions_sanitized_preserving_base_exception(self):
        for status in (300, 301, 302, 303, 307, 308):
            with self.subTest(status=status), self.assertRaises(SecurityError) as caught:
                reject_redirect(status, {'Location': 'https://evil.invalid/'})
            self.assertEqual(caught.exception.code, 'redirect')
        with self.assertRaises(SecurityError) as loc_on_200:
            reject_redirect(200, {'location': 'https://evil.invalid/'})
        self.assertEqual(loc_on_200.exception.code, 'redirect')
        reject_redirect(200, {'Content-Type': 'application/json'})

        secret = 'synthetic-dns-secret-999'

        def failing_resolver(host, port):
            raise RuntimeError(f'dns leak {secret}')

        try:
            self.allowlist.validate_url(
                'https://router.invalid/v1/chat/completions',
                approval_id=self.approval_id,
                resolver=failing_resolver,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'callback_error')
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
            self.assertNotIn(secret, repr(error))
            self.assertNotIn(secret, ''.join(traceback.format_exception(error)))
        else:
            self.fail('expected SecurityError')

        def interrupted_resolver(host, port):
            raise KeyboardInterrupt('operator stop')

        with self.assertRaises(KeyboardInterrupt):
            self.allowlist.validate_url(
                'https://router.invalid/v1/chat/completions',
                approval_id=self.approval_id,
                resolver=interrupted_resolver,
            )


class SecretCustodyAndRedactionTests(unittest.TestCase):
    def setUp(self):
        self.kms = _HandleTableFakeKms()
        self.audits: list[AuditRecord] = []
        self.service = SecretCustodyService(
            self.kms,
            ciphertext_location='postgres://primary-db/a2_secret_envelopes',
            wrapping_key_location='kms://vault-custody/kek-ring-a2',
            audit_sink=self.audits.append,
            clock=lambda: 1700000000.0,
        )
        self.secret_id = str(uuid4())
        self.key_id_v1 = 'kms://vault-custody/kek-a2-2026-01'
        self.key_id_v2 = 'kms://vault-custody/kek-a2-2026-02'
        self.aad = {'workspace_id': str(uuid4()), 'slot': 'chat_agent'}

    def test_wrap_unwrap_scrubs_bytearray_on_normal_exit_error_and_interrupt(self):
        raw_secret = b'synthetic-provider-key-alpha-1234'
        input_buf = bytearray(raw_secret)
        envelope, meta = self.service.wrap_secret(
            secret_id=self.secret_id,
            plaintext=input_buf,
            key_id=self.key_id_v1,
            aad=self.aad,
        )
        # Input bytearray must be scrubbed immediately after wrap!
        self.assertEqual(len(input_buf), 0)
        self.assertEqual(meta.version, 1)
        self.assertTrue(meta.present)
        self.assertIsNone(meta.rotated_at)
        self.assertFalse(meta.revoked)

        # Metadata, str, repr must never leak plaintext or ciphertext handle.
        for rendered in (repr(envelope), str(envelope), repr(meta), str(meta), str(meta.to_public_dict())):
            self.assertNotIn(raw_secret.decode(), rendered)
            self.assertNotIn('opaque-handle', rendered)

        # Normal exit scrubs bytearray.
        leaked_buf_ref = None
        with self.service.unwrap_secret(envelope) as active:
            self.assertEqual(repr(active), f'<BoundedPlaintext {REDACTED}>')
            self.assertEqual(str(active), f'<BoundedPlaintext {REDACTED}>')
            self.assertEqual(bytes(active.view()), raw_secret)
            leaked_buf_ref = active.buffer()
        self.assertIsNotNone(leaked_buf_ref)
        self.assertEqual(len(leaked_buf_ref), 0)
        self.assertTrue(active.is_scrubbed)
        with self.assertRaises(SecurityError):
            active.view()

        # Exception inside context still scrubs bytearray!
        err_buf_ref = None
        with self.assertRaises(ValueError):
            with self.service.unwrap_secret(envelope) as active_err:
                err_buf_ref = active_err.buffer()
                self.assertEqual(bytes(err_buf_ref), raw_secret)
                raise ValueError('caller failure')
        self.assertEqual(len(err_buf_ref), 0)
        self.assertTrue(active_err.is_scrubbed)

        # BaseException (KeyboardInterrupt) inside context still scrubs bytearray!
        kb_buf_ref = None
        with self.assertRaises(KeyboardInterrupt):
            with self.service.unwrap_secret(envelope) as active_kb:
                kb_buf_ref = active_kb.buffer()
                raise KeyboardInterrupt()
        self.assertEqual(len(kb_buf_ref), 0)
        self.assertTrue(active_kb.is_scrubbed)

        # KMS wrap error still scrubs caller's input bytearray and detaches exception!
        self.kms.fail_on['wrap'] = RuntimeError(f'kms failure {raw_secret.decode()}')
        fail_buf = bytearray(raw_secret)
        try:
            self.service.wrap_secret(
                secret_id=str(uuid4()),
                plaintext=fail_buf,
                key_id=self.key_id_v1,
                aad=self.aad,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'custody')
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
            self.assertNotIn(raw_secret.decode(), repr(error))
            self.assertNotIn(raw_secret.decode(), ''.join(traceback.format_exception(error)))
        else:
            self.fail('expected custody error')
        self.assertEqual(len(fail_buf), 0)

        # Audit sink failure during unwrap still scrubs unwrapped bytearray and never yields plaintext.
        unwrapped_refs: list[bytearray] = []
        orig_unwrap = self.kms.unwrap

        def tracking_unwrap(**kwargs):
            buf = orig_unwrap(**kwargs)
            unwrapped_refs.append(buf)
            return buf

        self.kms.fail_on.clear()
        self.kms.unwrap = tracking_unwrap  # type: ignore[method-assign]
        broken_audit_svc = SecretCustodyService(
            self.kms,
            ciphertext_location='postgres://primary-db/a2_secret_envelopes',
            wrapping_key_location='kms://vault-custody/kek-ring-a2',
            audit_sink=lambda _rec: (_ for _ in ()).throw(OSError('audit sink down')),
            clock=lambda: 1700000000.0,
        )
        with self.assertRaises(SecurityError) as audit_unwrap_err:
            with broken_audit_svc.unwrap_secret(envelope):
                self.fail('must not yield plaintext when audit fails')
        self.assertEqual(audit_unwrap_err.exception.code, 'audit')
        self.assertEqual(len(unwrapped_refs), 1)
        self.assertEqual(len(unwrapped_refs[0]), 0)

    def test_colocation_and_weak_key_id_rejection(self):
        colocated_pairs = [
            ('postgres://app-db/secrets', 'postgres://app-db/secrets'),
            ('postgres://app-db/secrets', 'postgres://app-db/kek'),
            ('s3://bucket/a2/secrets', 's3://bucket/a2'),
            ('s3://bucket/a2', 's3://bucket/a2/kek'),
            ('postgres://app-db/secrets', 'app-db'),
            ('postgres://app-db/secrets', 'same-db'),
            ('postgres://app-db/secrets', 'app-env'),
            ('postgres://app-db/secrets', 'local-file'),
            ('postgres://app-db/secrets', '.env'),
            ('postgres://app-db/secrets', 'file:///etc/keys/kek'),
            ('postgres://app-db/secrets', 'env:WRAP_KEY'),
            ('postgres://app-db/secrets', 'inline:raw-key'),
        ]
        for ct_loc, wk_loc in colocated_pairs:
            with self.subTest(ct_loc=ct_loc, wk_loc=wk_loc), self.assertRaises(SecurityError) as caught:
                validate_custody_separation(ct_loc, wk_loc)
            self.assertEqual(caught.exception.code, 'colocation')
            with self.assertRaises(SecurityError) as svc_caught:
                SecretCustodyService(self.kms, ciphertext_location=ct_loc, wrapping_key_location=wk_loc)
            self.assertEqual(svc_caught.exception.code, 'colocation')

        weak_or_colocated_keys = [
            ('', 'custody'),
            ('   ', 'custody'),
            ('short', 'custody'),
            ('aaaaaaaaaaaa', 'custody'),
            ('default-local', 'custody'),
            ('default-key', 'custody'),
            ('test-kek', 'custody'),
            ('test_dev_secret', 'custody'),
            ('placeholder-changeme', 'custody'),
            ('env:MASTER_KEY_01', 'colocation'),
            ('file:///var/run/kek', 'colocation'),
            ('inline:0123456789abcdef', 'colocation'),
            ('app-db:kek-primary-01', 'colocation'),
        ]
        for key_id, expected_code in weak_or_colocated_keys:
            with self.subTest(key_id=key_id), self.assertRaises(SecurityError) as caught:
                validate_key_id(key_id)
            self.assertEqual(caught.exception.code, expected_code)

    def test_rotation_and_revocation_semantics_fail_closed_on_replay(self):
        secret_bytes = b'synthetic-api-secret-rotate-77'
        env_v1, meta_v1 = self.service.wrap_secret(
            secret_id=self.secret_id,
            plaintext=bytearray(secret_bytes),
            key_id=self.key_id_v1,
            aad=self.aad,
        )
        self.assertEqual(meta_v1.version, 1)

        # Rotating to the same key_id is rejected.
        with self.assertRaises(SecurityError) as same_key:
            self.service.rotate_secret(env_v1, new_key_id=self.key_id_v1, rotated_at='2026-12-28T05:00:00Z')
        self.assertEqual(same_key.exception.code, 'custody')

        # Rotate to v2 under a distinct wrapping key.
        env_v2, meta_v2 = self.service.rotate_secret(
            env_v1,
            new_key_id=self.key_id_v2,
            rotated_at='2026-12-28T05:00:00Z',
        )
        self.assertEqual(meta_v2.version, 2)
        self.assertEqual(meta_v2.key_id, self.key_id_v2)
        self.assertEqual(meta_v2.rotated_at, '2026-12-28T05:00:00Z')
        self.assertTrue(meta_v2.present)

        # Old pre-rotation v1 envelope is superseded and fails closed.
        with self.assertRaises(SecurityError) as old_unwrap:
            with self.service.unwrap_secret(env_v1):
                pass
        self.assertEqual(old_unwrap.exception.code, 'revoked')

        # Rotated v2 envelope unwraps to exact bytes.
        with self.service.unwrap_secret(env_v2) as active:
            self.assertEqual(bytes(active.view()), secret_bytes)

        # Revoke v2; both v2 and a pre-revocation backup snapshot fail closed.
        revoked_v2, revoked_meta = self.service.revoke_secret(env_v2, revoked_at='2026-12-28T06:00:00Z')
        self.assertTrue(revoked_meta.revoked)
        self.assertFalse(revoked_meta.present)
        self.assertEqual(revoked_meta.revoked_at, '2026-12-28T06:00:00Z')
        self.assertEqual(self.kms.revoked_calls[-1], (self.secret_id, self.key_id_v2, 2))

        for candidate in (revoked_v2, env_v2, env_v1):
            with self.assertRaises(SecurityError) as revoked_err:
                with self.service.unwrap_secret(candidate):
                    pass
            self.assertEqual(revoked_err.exception.code, 'revoked')

        # Rotating a revoked secret fails closed.
        with self.assertRaises(SecurityError) as rotate_revoked:
            self.service.rotate_secret(env_v2, new_key_id='kms://vault-custody/kek-a2-2026-03', rotated_at='2026-12-28T07:00:00Z')
        self.assertEqual(rotate_revoked.exception.code, 'revoked')

        # Health summary exposes zero plaintext/ciphertext and reflects revocation.
        health = self.service.health_metadata([env_v2])
        self.assertEqual(health['active_secrets'], 0)
        self.assertFalse(health['secrets'][0]['present'])
        self.assertTrue(health['secrets'][0]['revoked'])
        self.assertNotIn(secret_bytes.decode(), str(health))
        self.assertNotIn('opaque-handle', str(health))

    def test_rotation_audit_failure_leaves_original_usable_and_retry_succeeds(self):
        secret_bytes = b'synthetic-api-secret-rotate-retry-88'
        fail_allow_rotate = True

        def flaky_audit_sink(record: AuditRecord) -> None:
            if fail_allow_rotate and record.action == 'secret_rotate' and record.outcome == 'allow':
                raise OSError('transient audit sink failure')

        service = SecretCustodyService(
            self.kms,
            ciphertext_location='postgres://primary-db/a2_secret_envelopes',
            wrapping_key_location='kms://vault-custody/kek-ring-a2',
            audit_sink=flaky_audit_sink,
            clock=lambda: 1700000000.0,
        )
        env_v1, meta_v1 = service.wrap_secret(
            secret_id=self.secret_id,
            plaintext=bytearray(secret_bytes),
            key_id=self.key_id_v1,
            aad=self.aad,
        )
        self.assertEqual(meta_v1.version, 1)

        with self.assertRaises(SecurityError) as audit_err:
            service.rotate_secret(env_v1, new_key_id=self.key_id_v2, rotated_at='2026-12-28T05:00:00Z')
        self.assertEqual(audit_err.exception.code, 'audit')
        self.assertIsNone(audit_err.exception.__context__)
        self.assertIsNone(audit_err.exception.__cause__)

        # Failed audit must not supersede v1: it remains usable and unwraps exact bytes.
        with service.unwrap_secret(env_v1) as active:
            self.assertEqual(bytes(active.view()), secret_bytes)

        # Retry succeeds once the transient audit failure clears and then supersedes v1.
        fail_allow_rotate = False
        rotated, rotated_meta = service.rotate_secret(
            env_v1,
            new_key_id=self.key_id_v2,
            rotated_at='2026-12-28T05:00:00Z',
        )
        self.assertEqual(rotated_meta.version, 2)
        self.assertEqual(rotated_meta.key_id, self.key_id_v2)
        with self.assertRaises(SecurityError) as old_unwrap:
            with service.unwrap_secret(env_v1):
                pass
        self.assertEqual(old_unwrap.exception.code, 'revoked')
        with service.unwrap_secret(rotated) as active:
            self.assertEqual(bytes(active.view()), secret_bytes)

    def test_custody_audit_clock_failure_is_sanitized_and_detached(self):
        secret = 'synthetic-clock-secret-654'
        clock_calls = 0

        def failing_clock() -> float:
            nonlocal clock_calls
            clock_calls += 1
            raise RuntimeError(f'injected clock leak {secret}')

        service = SecretCustodyService(
            self.kms,
            ciphertext_location='postgres://primary-db/a2_secret_envelopes',
            wrapping_key_location='kms://vault-custody/kek-ring-a2',
            audit_sink=self.audits.append,
            clock=failing_clock,
        )
        raw = b'synthetic-custody-clock-failure-secret'
        buf = bytearray(raw)
        try:
            service.wrap_secret(
                secret_id=self.secret_id,
                plaintext=buf,
                key_id=self.key_id_v1,
                aad=self.aad,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'audit')
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
            self.assertNotIn(secret, repr(error))
            self.assertNotIn(secret, ''.join(traceback.format_exception(error)))
        else:
            self.fail('expected audit SecurityError')
        self.assertEqual(clock_calls, 1)
        self.assertEqual(len(buf), 0)

    def test_strict_redaction_across_dicts_logs_health_and_audit(self):
        secret = 'sk-syntheticSecretValue987654321'
        bearer = f'Bearer {secret}'
        url_with_creds = f'https://svc:{secret}@router.invalid/v1/chat?api_key={secret}'

        self.assertNotIn(secret, redact_text(bearer))
        self.assertNotIn(secret, redact_text(url_with_creds))

        bounded = BoundedPlaintext(bytearray(secret.encode()))
        try:
            nested = {
                'Authorization': bearer,
                'x-api-key': secret,
                'nested': {'credential': secret, 'note': f'saw {url_with_creds}'},
                'buffer': bounded,
                'raw_bytes': secret.encode(),
                'status': 'ok',
            }
            sanitized = sanitize_health_output(nested, known_secrets=(secret,))
            serialized = str(sanitized)
            self.assertNotIn(secret, serialized)
            self.assertEqual(sanitized['Authorization'], REDACTED)
            self.assertEqual(sanitized['x-api-key'], REDACTED)
            self.assertEqual(sanitized['nested']['credential'], REDACTED)
            self.assertEqual(sanitized['buffer'], REDACTED)
            self.assertEqual(sanitized['raw_bytes'], REDACTED)
            self.assertEqual(sanitized['status'], 'ok')
        finally:
            bounded.scrub()

        # RedactingLogFilter scrubs registered secrets and bearer headers from logs.
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        log_filter = RedactingLogFilter(known_secrets=(secret,))
        handler.addFilter(log_filter)
        logger = logging.getLogger(f'graphstead.test.redact.{uuid4()}')
        logger.setLevel(logging.INFO)
        logger.propagate = False
        logger.addHandler(handler)
        try:
            logger.error('failed header=%s url=%s raw=%s', bearer, url_with_creds, secret)
        finally:
            logger.removeHandler(handler)
        logged = stream.getvalue()
        self.assertNotIn(secret, logged)
        self.assertIn(REDACTED, logged)

        # Audit records collected during wrap/unwrap never contain secret text.
        self.service.wrap_secret(
            secret_id=str(uuid4()),
            plaintext=bytearray(secret.encode()),
            key_id=self.key_id_v1,
            aad=self.aad,
        )
        for record in self.audits:
            self.assertNotIn(secret, str(record.to_dict()))
            self.assertNotIn(secret, repr(record))
            self.assertIsInstance(redact_value(record), dict)


class MultiLayerEgressGateTests(unittest.TestCase):
    def setUp(self):
        self.workspace_id = str(uuid4())
        self.approval_id = str(uuid4())
        self.url = 'https://router.invalid/v1/chat/completions'
        self.model = 'synthetic-chat-v1'
        self.now = 1000.0
        self.source_a = SourceRef(str(uuid4()), 2, hashlib.sha256(b'source-a').hexdigest())
        self.source_b = SourceRef(str(uuid4()), 5, hashlib.sha256(b'source-b').hexdigest())
        self.allowlist = EndpointAllowlist([
            EndpointRule(
                approval_id=self.approval_id,
                host='router.invalid',
                port=443,
                allowed_paths=frozenset({'/v1/chat/completions', '/v1/embeddings'}),
            )
        ])
        self.audits: list[AuditRecord] = []
        self.resolver_calls = 0

    def _resolver(self, host: str, port: int) -> list[str]:
        self.resolver_calls += 1
        return ['93.184.216.34']

    def _make_gate(self, *, live_authorizer=None, audit_sink=None) -> EgressGate:
        return EgressGate(
            allowlist=self.allowlist,
            resolver=self._resolver,
            live_authorizer=live_authorizer,
            audit_sink=self.audits.append if audit_sink is None else audit_sink,
            clock=lambda: self.now,
        )

    def _approval(self, **overrides) -> InstanceDestinationApproval:
        base = dict(
            approval_id=self.approval_id,
            destination_url=self.url,
            approved=True,
            revoked=False,
            allowed_slots=frozenset({ConnectorSlot.CHAT_AGENT, ConnectorSlot.WIKI_EXTRACTION}),
            policy_version=3,
            expires_at=2000.0,
        )
        base.update(overrides)
        return InstanceDestinationApproval(**base)

    def _slot(self, **overrides) -> WorkspaceSlotConfig:
        base = dict(
            workspace_id=self.workspace_id,
            slot=ConnectorSlot.WIKI_EXTRACTION,
            state=SlotState.ENABLED,
            destination_approval_id=self.approval_id,
            model_name=self.model,
            revoked=False,
            config_version=1,
        )
        base.update(overrides)
        return WorkspaceSlotConfig(**base)

    def _consent(self, source: SourceRef, **overrides) -> SourceEgressConsent:
        base = dict(
            workspace_id=self.workspace_id,
            source_id=source.source_id,
            source_revision=source.revision,
            content_sha256=source.content_sha256,
            slot=ConnectorSlot.WIKI_EXTRACTION,
            purpose='wiki-extraction',
            destination_approval_id=self.approval_id,
            model_name=self.model,
            policy_version=3,
            consent_version=1,
            expires_at=2000.0,
            granted=True,
            revoked=False,
            explicit_confirmation='ALLOW_SOURCE_EGRESS',
        )
        base.update(overrides)
        return SourceEgressConsent(**base)

    def _request(self, sources: tuple[SourceRef, ...] | None = None, **overrides) -> EgressRequest:
        base = dict(
            workspace_id=self.workspace_id,
            slot=ConnectorSlot.WIKI_EXTRACTION,
            purpose='wiki-extraction',
            destination_approval_id=self.approval_id,
            destination_url=self.url,
            model_name=self.model,
            sources=sources or (self.source_a,),
        )
        base.update(overrides)
        return EgressRequest(**base)

    def test_all_three_slots_default_disabled(self):
        defaults = default_slot_states()
        self.assertEqual(
            defaults,
            {
                ConnectorSlot.CHAT_AGENT: SlotState.DISABLED,
                ConnectorSlot.WIKI_EXTRACTION: SlotState.DISABLED,
                ConnectorSlot.OPTIONAL_EMBEDDING: SlotState.DISABLED,
            },
        )
        for slot in ConnectorSlot:
            cfg = WorkspaceSlotConfig(workspace_id=self.workspace_id, slot=slot)
            self.assertEqual(cfg.state, SlotState.DISABLED)
            approval = InstanceDestinationApproval(approval_id=self.approval_id, destination_url=self.url)
            self.assertFalse(approval.approved)

        # Default-DISABLED slot fails closed before even invoking the DNS resolver.
        gate = self._make_gate()
        self.resolver_calls = 0
        with self.assertRaises(SecurityError) as disabled_err:
            gate.authorize(
                self._request(),
                instance_approval=self._approval(),
                workspace_slot=WorkspaceSlotConfig(self.workspace_id, ConnectorSlot.WIKI_EXTRACTION),
                source_consents=(self._consent(self.source_a),),
            )
        self.assertEqual(disabled_err.exception.code, 'slot_disabled')
        self.assertEqual(self.resolver_calls, 0)

    def test_all_three_layers_required_and_zero_calls_when_any_layer_fails(self):
        gate = self._make_gate()
        req = self._request((self.source_a, self.source_b))
        consents = (self._consent(self.source_a), self._consent(self.source_b))

        # Full pass when all three layers + SSRF pass.
        decision = gate.authorize(
            req,
            instance_approval=self._approval(),
            workspace_slot=self._slot(),
            source_consents=consents,
        )
        self.assertTrue(decision.allowed)
        self.assertTrue(decision.a1_local_operation_preserved)
        self.assertEqual(decision.audit_record.outcome, 'allow')
        self.assertEqual(decision.audit_record.source_ids, (self.source_a.source_id, self.source_b.source_id))

        # Negative cases across all 3 layers.
        cases = [
            ('missing_slot', self._approval(), None, consents, 'slot_disabled'),
            ('default_disabled_slot', self._approval(), WorkspaceSlotConfig(self.workspace_id, ConnectorSlot.WIKI_EXTRACTION), consents, 'slot_disabled'),
            ('revoked_slot', self._approval(), self._slot(revoked=True), consents, 'revoked'),
            ('wrong_model_slot', self._approval(), self._slot(model_name='other-model'), consents, 'slot_disabled'),
            ('missing_approval', None, self._slot(), consents, 'consent'),
            ('unapproved_instance', self._approval(approved=False), self._slot(), consents, 'consent'),
            ('revoked_approval', self._approval(revoked=True), self._slot(), consents, 'revoked'),
            ('expired_approval', self._approval(expires_at=1000.0), self._slot(), consents, 'consent'),
            ('slot_not_in_approval', self._approval(allowed_slots=frozenset({ConnectorSlot.CHAT_AGENT})), self._slot(), consents, 'consent'),
            ('missing_consents', self._approval(), self._slot(), None, 'consent'),
            ('partial_multi_source_consent', self._approval(), self._slot(), (self._consent(self.source_a),), 'consent'),
            ('ungranted_consent', self._approval(), self._slot(), (self._consent(self.source_a, granted=False), self._consent(self.source_b)), 'consent'),
            ('missing_explicit_confirmation', self._approval(), self._slot(), (self._consent(self.source_a, explicit_confirmation=''), self._consent(self.source_b)), 'consent'),
            ('revoked_source_consent', self._approval(), self._slot(), (self._consent(self.source_a, revoked=True), self._consent(self.source_b)), 'revoked'),
            ('expired_source_consent', self._approval(), self._slot(), (self._consent(self.source_a, expires_at=999.0), self._consent(self.source_b)), 'consent'),
            ('stale_source_revision', self._approval(), self._slot(), (self._consent(self.source_a, source_revision=1), self._consent(self.source_b)), 'consent'),
            ('stale_source_hash', self._approval(), self._slot(), (self._consent(self.source_a, content_sha256='0' * 64), self._consent(self.source_b)), 'consent'),
            ('policy_version_mismatch', self._approval(policy_version=4), self._slot(), consents, 'consent'),
        ]
        for label, approval, slot_cfg, src_consents, expected_code in cases:
            with self.subTest(case=label):
                outbound_called = False
                a1_called = False

                def invoke(_ep):
                    nonlocal outbound_called
                    outbound_called = True
                    return 'a2-result'

                def local_a1():
                    nonlocal a1_called
                    a1_called = True
                    return 'a1-local-result'

                with self.assertRaises(SecurityError) as caught:
                    gate.authorize(
                        req,
                        instance_approval=approval,
                        workspace_slot=slot_cfg,
                        source_consents=src_consents,
                    )
                self.assertEqual(caught.exception.code, expected_code)
                used_a2, result = gate.evaluate_with_a1_fallback(
                    req,
                    instance_approval=approval,
                    workspace_slot=slot_cfg,
                    source_consents=src_consents,
                    invoke=invoke,
                    local_a1_fallback=local_a1,
                )
                self.assertFalse(used_a2)
                self.assertFalse(outbound_called)
                self.assertTrue(a1_called)
                self.assertEqual(result, 'a1-local-result')

    def test_callback_errors_detach_secrets_and_preserve_keyboard_interrupt(self):
        secret = 'synthetic-live-auth-secret-555'

        def broken_live_auth(req, ep):
            try:
                raise ValueError(f'inner context {secret}')
            except ValueError as inner:
                raise RuntimeError(f'outer callback {secret}') from inner

        gate = self._make_gate(live_authorizer=broken_live_auth)
        req = self._request()
        consents = (self._consent(self.source_a),)

        # Even inside an active outer caller exception, SecurityError must detach both __context__ and __cause__.
        try:
            raise RuntimeError(f'caller outer context {secret}')
        except RuntimeError:
            try:
                gate.authorize(
                    req,
                    instance_approval=self._approval(),
                    workspace_slot=self._slot(),
                    source_consents=consents,
                )
            except SecurityError as error:
                self.assertEqual(error.code, 'callback_error')
                self.assertIsNone(error.__context__)
                self.assertIsNone(error.__cause__)
                self.assertNotIn(secret, repr(error))
                self.assertNotIn(secret, ''.join(traceback.format_exception(error)))
            else:
                self.fail('expected detached SecurityError')

        # Hostile SecurityError with custom secret attribute must be replaced by a clean instance.
        def hostile_security_error(req, ep):
            unsafe = SecurityError('consent')
            unsafe.leaked_secret = secret  # type: ignore[attr-defined]
            raise unsafe

        gate_hostile = self._make_gate(live_authorizer=hostile_security_error)
        try:
            gate_hostile.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'consent')
            self.assertFalse(hasattr(error, 'leaked_secret'))
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
        else:
            self.fail('expected SecurityError')

        # Truthy non-bool return from live_authorizer must fail closed.
        gate_truthy = self._make_gate(live_authorizer=lambda r, ep: 1)  # type: ignore[arg-type,return-value]
        with self.assertRaises(SecurityError) as truthy_err:
            gate_truthy.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        self.assertEqual(truthy_err.exception.code, 'consent')

        # KeyboardInterrupt MUST propagate through both authorize and evaluate_with_a1_fallback!
        def interrupted_live_auth(req, ep):
            raise KeyboardInterrupt('stop now')

        gate_kb = self._make_gate(live_authorizer=interrupted_live_auth)
        with self.assertRaises(KeyboardInterrupt):
            gate_kb.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        with self.assertRaises(KeyboardInterrupt):
            gate_kb.evaluate_with_a1_fallback(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
                invoke=lambda _ep: self.fail('must not invoke'),
                local_a1_fallback=lambda: self.fail('must not swallow KeyboardInterrupt'),
            )

        # Audit sink failure fails closed with zero invoke calls.
        def broken_audit(_record):
            raise OSError(f'audit disk leak {secret}')

        gate_audit = self._make_gate(audit_sink=broken_audit)
        try:
            gate_audit.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        except SecurityError as audit_err:
            self.assertEqual(audit_err.code, 'audit')
            self.assertIsNone(audit_err.__context__)
            self.assertIsNone(audit_err.__cause__)
            self.assertNotIn(secret, repr(audit_err))
        else:
            self.fail('expected audit SecurityError')

    def test_clock_failure_triggers_one_a1_fallback_without_reinvoking_clock_or_a2(self):
        secret = 'synthetic-clock-secret-321'
        clock_calls = 0

        def failing_clock() -> float:
            nonlocal clock_calls
            clock_calls += 1
            raise RuntimeError(f'clock failure {secret}')

        gate = EgressGate(
            allowlist=self.allowlist,
            resolver=self._resolver,
            live_authorizer=lambda _req, _ep: True,
            audit_sink=self.audits.append,
            clock=failing_clock,
        )
        req = self._request()
        consents = (self._consent(self.source_a),)

        # Direct authorize raises a detached fixed-code SecurityError and calls the clock once.
        try:
            gate.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'callback_error')
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
            self.assertNotIn(secret, repr(error))
            self.assertNotIn(secret, ''.join(traceback.format_exception(error)))
        else:
            self.fail('expected SecurityError from failing clock')
        self.assertEqual(clock_calls, 1)

        # evaluate_with_a1_fallback performs exactly one local A1 fallback and zero A2 calls.
        clock_calls = 0
        self.resolver_calls = 0
        a1_calls = 0
        a2_calls = 0

        def local_a1():
            nonlocal a1_calls
            a1_calls += 1
            return 'a1-local'

        def invoke(_ep):
            nonlocal a2_calls
            a2_calls += 1
            return 'a2-remote'

        used_a2, result = gate.evaluate_with_a1_fallback(
            req,
            instance_approval=self._approval(),
            workspace_slot=self._slot(),
            source_consents=consents,
            invoke=invoke,
            local_a1_fallback=local_a1,
        )
        self.assertFalse(used_a2)
        self.assertEqual(result, 'a1-local')
        self.assertEqual(a1_calls, 1)
        self.assertEqual(a2_calls, 0)
        self.assertEqual(self.resolver_calls, 0)
        self.assertEqual(clock_calls, 1)

    def test_audit_timestamp_clock_failure_triggers_one_a1_fallback_without_clock_retry(self):
        secret = 'synthetic-clock-audit-secret-987'
        clock_calls = 0

        def second_call_failing_clock() -> float:
            nonlocal clock_calls
            clock_calls += 1
            if clock_calls == 1:
                return self.now
            raise RuntimeError(f'clock audit timestamp leak {secret}')

        gate = EgressGate(
            allowlist=self.allowlist,
            resolver=self._resolver,
            audit_sink=self.audits.append,
            clock=second_call_failing_clock,
        )
        req = self._request()
        consents = (self._consent(self.source_a),)

        try:
            gate.authorize(
                req,
                instance_approval=self._approval(),
                workspace_slot=self._slot(),
                source_consents=consents,
            )
        except SecurityError as error:
            self.assertEqual(error.code, 'audit')
            self.assertIsNone(error.__context__)
            self.assertIsNone(error.__cause__)
            self.assertNotIn(secret, repr(error))
            self.assertNotIn(secret, ''.join(traceback.format_exception(error)))
        else:
            self.fail('expected audit SecurityError from clock failure')
        self.assertEqual(clock_calls, 2)

        clock_calls = 0
        a1_calls = 0
        a2_calls = 0

        def local_a1():
            nonlocal a1_calls
            a1_calls += 1
            return 'a1-local'

        def invoke(_ep):
            nonlocal a2_calls
            a2_calls += 1
            return 'a2-remote'

        used_a2, result = gate.evaluate_with_a1_fallback(
            req,
            instance_approval=self._approval(),
            workspace_slot=self._slot(),
            source_consents=consents,
            invoke=invoke,
            local_a1_fallback=local_a1,
        )
        self.assertFalse(used_a2)
        self.assertEqual(result, 'a1-local')
        self.assertEqual(a1_calls, 1)
        self.assertEqual(a2_calls, 0)
        # First call supplies 'now'; second fails at audit timestamp and is not retried.
        self.assertEqual(clock_calls, 2)

    def test_clock_interrupts_propagate_unchanged_without_a1_fallback_or_a2(self):
        req = self._request()
        for interrupt in (KeyboardInterrupt('operator stop'), SystemExit(3)):
            with self.subTest(interrupt=type(interrupt).__name__):
                clock_calls = 0

                def interrupting_clock(exc=interrupt):
                    nonlocal clock_calls
                    clock_calls += 1
                    raise exc

                gate = EgressGate(
                    allowlist=self.allowlist,
                    resolver=self._resolver,
                    audit_sink=self.audits.append,
                    clock=interrupting_clock,
                )
                a1_calls = 0

                def local_a1():
                    nonlocal a1_calls
                    a1_calls += 1
                    return 'a1'

                with self.assertRaises(type(interrupt)):
                    gate.evaluate_with_a1_fallback(
                        req,
                        instance_approval=self._approval(),
                        workspace_slot=self._slot(),
                        source_consents=(self._consent(self.source_a),),
                        invoke=lambda _ep: self.fail('must not call A2'),
                        local_a1_fallback=local_a1,
                    )
                self.assertEqual(clock_calls, 1)
                self.assertEqual(a1_calls, 0)

    def test_audit_record_rejects_unvalidated_content_or_non_uuid_sources(self):
        with self.assertRaises(SecurityError):
            AuditRecord(
                event_id=str(uuid4()),
                timestamp=1000.0,
                action='egress_check',
                outcome='deny',
                reason_code='raw secret error message',
            ).validate()
        with self.assertRaises(SecurityError):
            AuditRecord(
                event_id=str(uuid4()),
                timestamp=1000.0,
                action='egress_check',
                outcome='allow',
                reason_code='ok',
                source_ids=('Private Note Title',),
            ).validate()


class ProviderDialectAndJevHookTests(unittest.TestCase):
    def test_explicit_dialect_capability_tokenizer_and_dimension_validation(self):
        chat_profile = ProviderCapabilityProfile(
            provider_id='synthetic-gateway',
            dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
            model_name='synthetic-chat-v1',
            tokenizer_fingerprint='tiktoken-cl100k-fixture-v1',
            capabilities=frozenset({ProviderCapability.TEXT}),
        )
        self.assertEqual(
            validate_provider_contract(
                slot=ConnectorSlot.CHAT_AGENT,
                profile=chat_profile,
                expected_tokenizer='tiktoken-cl100k-fixture-v1',
                required_capabilities=frozenset({ProviderCapability.TEXT}),
            ),
            ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
        )

        embed_profile = ProviderCapabilityProfile(
            provider_id='synthetic-embedder',
            dialect=ProviderDialect.EMBEDDINGS_V1,
            model_name='synthetic-embed-384',
            tokenizer_fingerprint='minilm-fixture-v1',
            capabilities=frozenset({ProviderCapability.EMBEDDING}),
            embedding_dimension=384,
        )
        self.assertEqual(
            validate_provider_contract(
                slot=ConnectorSlot.OPTIONAL_EMBEDDING,
                profile=embed_profile,
                expected_tokenizer='minilm-fixture-v1',
                required_capabilities=frozenset({ProviderCapability.EMBEDDING}),
                expected_dimension=384,
            ),
            ProviderDialect.EMBEDDINGS_V1,
        )

        jev_profile = ProviderCapabilityProfile(
            provider_id='sanhouse-choice',
            dialect=ProviderDialect.JEV_CHOICE_INDEX_V1,
            model_name='jev-choice-fixture',
            tokenizer_fingerprint='jev-choice-v1',
            capabilities=frozenset({ProviderCapability.TYPED_CHOICE}),
        )
        self.assertEqual(
            validate_provider_contract(
                slot=ConnectorSlot.WIKI_EXTRACTION,
                profile=jev_profile,
                expected_tokenizer='jev-choice-v1',
                required_capabilities=frozenset({ProviderCapability.TYPED_CHOICE}),
            ),
            ProviderDialect.JEV_CHOICE_INDEX_V1,
        )

    def test_implicit_openai_parity_iamrouter_and_mismatches_rejected(self):
        # Reject implicit OpenAI-compatible parity assumptions & unverified IAMRouter claim.
        for bad_dialect in ('openai-compatible', 'openai', 'responses', 'auto', 'default', 'iamrouter'):
            with self.subTest(bad_dialect=bad_dialect), self.assertRaises(SecurityError) as caught:
                ProviderCapabilityProfile(
                    provider_id='synthetic-gateway',
                    dialect=bad_dialect,
                    model_name='synthetic-model',
                    tokenizer_fingerprint='fixture-tok-v1',
                    capabilities=frozenset({ProviderCapability.TEXT}),
                ).validate()
            self.assertEqual(caught.exception.code, 'dialect')

        with self.assertRaises(SecurityError) as parity_err:
            ProviderCapabilityProfile(
                provider_id='synthetic-gateway',
                dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
                model_name='synthetic-model',
                tokenizer_fingerprint='fixture-tok-v1',
                capabilities=frozenset({ProviderCapability.TEXT}),
                assume_openai_parity=True,
            ).validate()
        self.assertEqual(parity_err.exception.code, 'dialect')

        with self.assertRaises(SecurityError) as iamrouter_err:
            ProviderCapabilityProfile(
                provider_id='synthetic-gateway',
                dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
                model_name='synthetic-model',
                tokenizer_fingerprint='fixture-tok-v1',
                capabilities=frozenset({ProviderCapability.TEXT}),
                iamrouter_verified=True,
            ).validate()
        self.assertEqual(iamrouter_err.exception.code, 'dialect')

        # Capability mismatch for dialect.
        with self.assertRaises(SecurityError) as cap_err:
            ProviderCapabilityProfile(
                provider_id='synthetic-gateway',
                dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
                model_name='synthetic-model',
                tokenizer_fingerprint='fixture-tok-v1',
                capabilities=frozenset({ProviderCapability.TEXT, ProviderCapability.EMBEDDING}),
            ).validate()
        self.assertEqual(cap_err.exception.code, 'capability')

        # Tokenizer mismatch.
        chat_profile = ProviderCapabilityProfile(
            provider_id='synthetic-gateway',
            dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
            model_name='synthetic-model',
            tokenizer_fingerprint='tok-a',
            capabilities=frozenset({ProviderCapability.TEXT}),
        )
        with self.assertRaises(SecurityError) as tok_err:
            validate_provider_contract(
                slot=ConnectorSlot.CHAT_AGENT,
                profile=chat_profile,
                expected_tokenizer='tok-b',
                required_capabilities=frozenset({ProviderCapability.TEXT}),
            )
        self.assertEqual(tok_err.exception.code, 'tokenizer')

        # Embedding dimension mismatch (1536 vs 384) and unexpected dimension on chat slot.
        embed_profile = ProviderCapabilityProfile(
            provider_id='synthetic-embedder',
            dialect=ProviderDialect.EMBEDDINGS_V1,
            model_name='synthetic-embed-1536',
            tokenizer_fingerprint='tok-embed',
            capabilities=frozenset({ProviderCapability.EMBEDDING}),
            embedding_dimension=1536,
        )
        with self.assertRaises(SecurityError) as dim_err:
            validate_provider_contract(
                slot=ConnectorSlot.OPTIONAL_EMBEDDING,
                profile=embed_profile,
                expected_tokenizer='tok-embed',
                required_capabilities=frozenset({ProviderCapability.EMBEDDING}),
                expected_dimension=384,
            )
        self.assertEqual(dim_err.exception.code, 'dimension')

        with self.assertRaises(SecurityError) as chat_dim_err:
            ProviderCapabilityProfile(
                provider_id='synthetic-gateway',
                dialect=ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
                model_name='synthetic-model',
                tokenizer_fingerprint='tok-a',
                capabilities=frozenset({ProviderCapability.TEXT}),
                embedding_dimension=384,
            ).validate()
        self.assertEqual(chat_dim_err.exception.code, 'dimension')

        # Vector dimension & finite float checks.
        self.assertEqual(validate_embedding_vector([0.1, -0.2, 0.3], expected_dimension=3), (0.1, -0.2, 0.3))
        for bad_vec in ([0.1, 0.2], [0.1, math.nan, 0.3], [0.1, math.inf, 0.3], [True, 0.2, 0.3], '123'):
            with self.subTest(bad_vec=bad_vec), self.assertRaises(SecurityError) as vec_err:
                validate_embedding_vector(bad_vec, expected_dimension=3)
            self.assertEqual(vec_err.exception.code, 'dimension')

    def test_jev_choice_index_v1_contract_hook(self):
        options = ['reference', 'project', 'journal', 'no_suggestion']
        req = validate_jev_choice_request(
            state={'note': {'title': 'Fixture', 'markdown': 'Synthetic note'}},
            instruction='Which document category best describes this note?',
            options=options,
            contract=JEV_CHOICE_CONTRACT,
        )
        self.assertEqual(req.contract, 'choice-index-v1')
        self.assertEqual(req.options, tuple(options))

        result = validate_jev_choice_response(
            {'index': 1, 'choice': 'project', 'probabilities': [0.1, 0.7, 0.1, 0.1]},
            options,
        )
        self.assertEqual(result.contract, 'choice-index-v1')
        self.assertEqual(result.index, 1)
        self.assertEqual(result.choice, 'project')
        self.assertEqual(result.probabilities, (0.1, 0.7, 0.1, 0.1))
        self.assertFalse(result.probabilities_calibrated)

        # Reject wrong contract, chat text envelopes, ambiguous index/choice, bad probabilities, bools.
        with self.assertRaises(SecurityError) as bad_contract:
            validate_jev_choice_request(
                state={'note': {}},
                instruction='Classify',
                options=options,
                contract='chat-completions-text-v1',
            )
        self.assertEqual(bad_contract.exception.code, 'jev_contract')

        with self.assertRaises(SecurityError) as oversize:
            validate_jev_choice_request(
                state={'note': {'markdown': 'x' * 13000}},
                instruction='Classify',
                options=options,
            )
        self.assertEqual(oversize.exception.code, 'jev_contract')

        bad_responses = [
            {'choices': [{'message': {'role': 'assistant', 'content': 'project'}}]},
            {'index': True, 'choice': 'project'},
            {'index': 4, 'choice': 'project'},
            {'index': 0, 'choice': 'project'},
            {'index': 1, 'choice': 'project', 'probabilities': [0.5, 0.5]},
            {'index': 1, 'choice': 'project', 'probabilities': [0.1, math.nan, 0.1, 0.1]},
            {'index': 1, 'choice': 'project', 'probabilities': [0.1, 1.5, 0.1, 0.1]},
            {'index': 1, 'choice': 'project', 'probabilities': [True, 0.1, 0.1, 0.1]},
        ]
        for bad_resp in bad_responses:
            with self.subTest(bad_resp=bad_resp), self.assertRaises(SecurityError) as resp_err:
                validate_jev_choice_response(bad_resp, options)
            self.assertEqual(resp_err.exception.code, 'jev_contract')


if __name__ == '__main__':
    unittest.main()
