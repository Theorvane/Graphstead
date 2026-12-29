"""Pure, default-DISABLED A2 connector security and secret-custody contracts.

Unintegrated, mock-only security foundation for #30 (parent #27).
- Zero live network, DNS, socket, HTTP, or provider calls.
- Zero custom cryptographic constructions or persistent secret storage.
- Zero IAMRouter deployment, compatibility, or verification claims.
- Preserves local A1 operation when optional A2 slots are disabled or denied.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from enum import Enum
import ipaddress
import json
import logging
import math
import re
import time
from typing import Any, Iterator, NoReturn, Protocol, runtime_checkable
from urllib.parse import urlsplit
from uuid import UUID, uuid4

REDACTED = '[REDACTED]'

JEV_CHOICE_CONTRACT = 'choice-index-v1'
JEV_MIN_OPTIONS = 2
JEV_MAX_OPTIONS = 12
JEV_MAX_OPTION_LEN = 180
JEV_MAX_PAYLOAD_BYTES = 12000

MAX_URL_LENGTH = 2048
MAX_PLAINTEXT_BYTES = 8192
MAX_SOURCES_PER_REQUEST = 32
MAX_EMBEDDING_DIMENSION = 16384

_HOST_LABEL_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$')
_MODEL_NAME_RE = re.compile(r'^[A-Za-z0-9_./:-]{1,128}$')
_TOKENIZER_RE = re.compile(r'^[A-Za-z0-9_.:/-]{1,128}$')
_PROVIDER_ID_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{1,63}$')
_KEY_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.:/@-]{7,255}$')
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_ISO_UTC_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$')

_WEAK_KEY_ID_TOKENS = frozenset({
    'default', 'test', 'testing', 'dev', 'local', 'localhost', 'none', 'null',
    'changeme', 'password', 'secret', 'dummy', 'placeholder', 'hardcoded',
    'sample', 'example', 'insecure', 'plaintext', 'unencrypted', 'temp', 'tmp',
    'key', 'kek', 'dek',
})

_COLOCATED_KEY_PREFIXES = (
    'env:', 'file:', 'file://', 'inline:', 'literal:', 'raw:', 'plaintext:',
    'local-file:', 'app-db:', 'same-db:', 'app-env:', 'dot-env:', 'sqlite:',
)

_COLOCATED_LOCATIONS = frozenset({
    'same-db', 'app-db', 'app-env', 'local-file', 'co-located', 'colocated',
    'plaintext', 'sqlite', 'dot-env', '.env', 'local', 'inline', 'memory-only',
})

_SENSITIVE_FIELD_SUBSTRINGS = (
    'authorization', 'proxy-authorization', 'api_key', 'apikey', 'x-api-key',
    'token', 'secret', 'password', 'passwd', 'credential', 'private_key',
    'wrapping_key', 'kms_key_material', 'cookie', 'bearer', 'plaintext',
    'ciphertext', 'raw_key', 'master_key', 'passphrase',
)

_TEXT_REDACT_PATTERNS = (
    # Authorization headers or Bearer/Basic/Token credentials.
    re.compile(r'(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{4,}'),
    # URL userinfo credentials: scheme://user:pass@host or scheme://user@host.
    re.compile(r'(?i)([a-z][a-z0-9+.-]*://)([^/\s@]+)@'),
    # Common API key/token prefixes.
    re.compile(r'\b(?:sk|pk|gho|ghp|ghu|ghs|ghr|xox[baprs]|AKIA)[A-Za-z0-9_-]{8,}\b'),
    # Secret-bearing query parameters.
    re.compile(r'(?i)([?&](?:api[_-]?key|token|secret|access_token|key|password|auth)=)([^&#\s]+)'),
)

_METADATA_IPS = frozenset({
    ipaddress.ip_address('169.254.169.254'),
    ipaddress.ip_address('169.254.170.2'),
    ipaddress.ip_address('100.100.100.200'),
    ipaddress.ip_address('fd00:ec2::254'),
})

_IPV4_BLOCKED_NETS = (
    ipaddress.ip_network('0.0.0.0/8'),          # "This" network
    ipaddress.ip_network('100.64.0.0/10'),      # Shared Address Space / CGNAT
    ipaddress.ip_network('127.0.0.0/8'),        # Loopback
    ipaddress.ip_network('169.254.0.0/16'),     # Link-local / cloud metadata
    ipaddress.ip_network('192.0.0.0/24'),       # IETF protocol assignments
    ipaddress.ip_network('192.0.2.0/24'),       # TEST-NET-1
    ipaddress.ip_network('198.18.0.0/15'),      # Benchmarking
    ipaddress.ip_network('198.51.100.0/24'),    # TEST-NET-2
    ipaddress.ip_network('203.0.113.0/24'),     # TEST-NET-3
    ipaddress.ip_network('224.0.0.0/4'),        # Multicast
    ipaddress.ip_network('240.0.0.0/4'),        # Reserved / broadcast
)

_IPV4_PRIVATE_NETS = (
    ipaddress.ip_network('10.0.0.0/8'),
    ipaddress.ip_network('172.16.0.0/12'),
    ipaddress.ip_network('192.168.0.0/16'),
)

_IPV6_BLOCKED_NETS = (
    ipaddress.ip_network('::/128'),             # Unspecified
    ipaddress.ip_network('::1/128'),            # Loopback
    ipaddress.ip_network('::/96'),              # Deprecated IPv4-compatible
    ipaddress.ip_network('::ffff:0:0/96'),      # IPv4-mapped IPv6
    ipaddress.ip_network('64:ff9b::/96'),       # NAT64 well-known prefix
    ipaddress.ip_network('64:ff9b:1::/48'),     # NAT64 local-use prefix
    ipaddress.ip_network('100::/64'),           # Discard-only
    ipaddress.ip_network('2001::/32'),          # Teredo
    ipaddress.ip_network('2001:db8::/32'),      # Documentation
    ipaddress.ip_network('2002::/16'),          # 6to4
    ipaddress.ip_network('fe80::/10'),          # Link-local
    ipaddress.ip_network('fec0::/10'),          # Deprecated site-local
    ipaddress.ip_network('ff00::/8'),           # Multicast
)

_IPV6_PRIVATE_NETS = (
    ipaddress.ip_network('fc00::/7'),           # Unique Local Address (ULA)
)


class SecurityError(Exception):
    """Fixed local diagnostic code only; never retains secrets or raw messages."""

    CODES = frozenset({
        'configuration',
        'allowlist',
        'ssrf',
        'redirect',
        'custody',
        'colocation',
        'revoked',
        'slot_disabled',
        'consent',
        'callback_error',
        'audit',
        'dialect',
        'capability',
        'tokenizer',
        'dimension',
        'jev_contract',
        'transport',
    })

    def __init__(self, code: str) -> None:
        safe_code = code if type(code) is str and code in self.CODES else 'configuration'
        self.code = safe_code
        super().__init__(safe_code)

    def __repr__(self) -> str:
        return f'SecurityError({self.code!r})'


def raise_security_error(code: str) -> NoReturn:
    """Raise a fresh fixed-code SecurityError detached from any active exception graph.

    Explicitly clears ``__context__`` and ``__cause__`` after ``from None`` so
    originating provider, callback, or custody exceptions cannot escape via the
    exception object graph. Never intercepts ``BaseException`` subclasses such as
    ``KeyboardInterrupt`` or ``SystemExit``.
    """
    safe_code = code if type(code) is str and code in SecurityError.CODES else 'configuration'
    error = SecurityError(safe_code)
    try:
        raise error from None
    except SecurityError:
        error.__context__ = None
        error.__cause__ = None
        raise


def _extract_safe_code(error: SecurityError, fallback: str) -> str:
    code = getattr(error, 'code', None)
    return code if type(code) is str and code in SecurityError.CODES else fallback


def _is_valid_uuid(value: Any) -> bool:
    if type(value) is not str:
        return False
    try:
        parsed = UUID(value)
    except ValueError:
        return False
    return str(parsed) == value.lower()


def _is_valid_iso_utc(value: Any) -> bool:
    return type(value) is str and bool(_ISO_UTC_RE.fullmatch(value))


# ---------------------------------------------------------------------------
# Strict redaction helpers
# ---------------------------------------------------------------------------

def _is_sensitive_key(key: str) -> bool:
    lowered = key.lower().replace('-', '_')
    return any(token in lowered for token in _SENSITIVE_FIELD_SUBSTRINGS)


def redact_text(text: str, *, known_secrets: Iterable[str] = ()) -> str:
    """Redact common credential shapes and any explicitly supplied secret values."""
    if not isinstance(text, str):
        return REDACTED
    output = text
    for secret in known_secrets:
        if isinstance(secret, str) and secret:
            output = output.replace(secret, REDACTED)
    output = _TEXT_REDACT_PATTERNS[0].sub(lambda m: f'{m.group(1)} {REDACTED}', output)
    output = _TEXT_REDACT_PATTERNS[1].sub(lambda m: f'{m.group(1)}{REDACTED}@', output)
    output = _TEXT_REDACT_PATTERNS[2].sub(REDACTED, output)
    output = _TEXT_REDACT_PATTERNS[3].sub(lambda m: f'{m.group(1)}{REDACTED}', output)
    return output


def redact_value(value: Any, *, known_secrets: Iterable[str] = ()) -> Any:
    """Recursively sanitize nested values so plaintext secrets never escape."""
    secrets_tuple = tuple(s for s in known_secrets if isinstance(s, str) and s)
    if isinstance(value, (BoundedPlaintext, bytearray, memoryview, bytes)):
        return REDACTED
    if isinstance(value, WrappedSecretEnvelope):
        return value.metadata().to_public_dict()
    if isinstance(value, SecretMetadata):
        return value.to_public_dict()
    if isinstance(value, AuditRecord):
        return redact_value(value.to_dict(), known_secrets=secrets_tuple)
    if isinstance(value, str):
        return redact_text(value, known_secrets=secrets_tuple)
    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for k, v in value.items():
            key_str = redact_text(str(k), known_secrets=secrets_tuple)
            if _is_sensitive_key(str(k)):
                sanitized[key_str] = REDACTED
            else:
                sanitized[key_str] = redact_value(v, known_secrets=secrets_tuple)
        return sanitized
    if isinstance(value, tuple):
        return tuple(redact_value(item, known_secrets=secrets_tuple) for item in value)
    if isinstance(value, list):
        return [redact_value(item, known_secrets=secrets_tuple) for item in value]
    if isinstance(value, (set, frozenset)):
        return [redact_value(item, known_secrets=secrets_tuple) for item in sorted(value, key=str)]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return redact_text(repr(value), known_secrets=secrets_tuple)


def sanitize_health_output(
    payload: Mapping[str, Any],
    *,
    known_secrets: Iterable[str] = (),
) -> dict[str, Any]:
    """Return a secret-free health payload suitable for operator diagnostics."""
    if not isinstance(payload, Mapping):
        raise_security_error('configuration')
    result = redact_value(payload, known_secrets=known_secrets)
    if not isinstance(result, dict):
        raise_security_error('configuration')
    return result


class RedactingLogFilter(logging.Filter):
    """Stdlib logging filter that scrubs registered secrets and credential shapes."""

    def __init__(self, known_secrets: Iterable[str] = ()) -> None:
        super().__init__()
        self._secrets: set[str] = {s for s in known_secrets if isinstance(s, str) and s}

    def register_secret(self, secret: str) -> None:
        if isinstance(secret, str) and secret:
            self._secrets.add(secret)

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except Exception:
            rendered = str(record.msg)
        record.msg = redact_text(rendered, known_secrets=self._secrets)
        record.args = ()
        return True


# ---------------------------------------------------------------------------
# (a) Endpoint allowlist & SSRF validator
# ---------------------------------------------------------------------------

ResolverFn = Callable[[str, int], Sequence[str]]


def _parse_strict_ip(raw_ip: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Parse a canonical IP address string; reject zone IDs, brackets, and non-IP text."""
    if type(raw_ip) is not str or not raw_ip or any(c.isspace() for c in raw_ip):
        raise_security_error('ssrf')
    if '%' in raw_ip or '[' in raw_ip or ']' in raw_ip or '/' in raw_ip:
        raise_security_error('ssrf')
    try:
        addr = ipaddress.ip_address(raw_ip)
    except ValueError:
        raise_security_error('ssrf')
    return addr


def _is_explicitly_private_only(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """True only for RFC1918 IPv4 or RFC4193 ULA IPv6, excluding metadata/loopback/link-local."""
    if addr in _METADATA_IPS:
        return False
    if isinstance(addr, ipaddress.IPv4Address):
        if any(addr in net for net in _IPV4_BLOCKED_NETS):
            return False
        return any(addr in net for net in _IPV4_PRIVATE_NETS)
    if addr.ipv4_mapped is not None:
        return False
    if any(addr in net for net in _IPV6_BLOCKED_NETS):
        return False
    return any(addr in net for net in _IPV6_PRIVATE_NETS)


def validate_resolved_ip(
    raw_ip: str,
    *,
    approved_private_ips: frozenset[str] = frozenset(),
) -> str:
    """Validate a single resolved IP address against SSRF rules.

    Blocks loopback, link-local, cloud metadata (including 169.254.169.254),
    multicast, unspecified, reserved, CGNAT/shared, documentation, IPv4-mapped
    IPv6 bypasses, 6to4, Teredo, NAT64, and private/RFC1918/ULA ranges by
    default. Only exact single-host private IPs explicitly listed in
    ``approved_private_ips`` are permitted when private access is configured.
    """
    addr = _parse_strict_ip(raw_ip)
    canonical = addr.compressed

    # Always block cloud metadata regardless of any allowlist setting.
    if addr in _METADATA_IPS:
        raise_security_error('ssrf')

    if isinstance(addr, ipaddress.IPv6Address):
        # Reject ALL IPv4-mapped IPv6 bypasses (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254).
        if addr.ipv4_mapped is not None:
            raise_security_error('ssrf')
        if addr.sixtofour is not None or addr.teredo is not None:
            raise_security_error('ssrf')
        if any(addr in net for net in _IPV6_BLOCKED_NETS):
            raise_security_error('ssrf')
        if any(addr in net for net in _IPV6_PRIVATE_NETS):
            if canonical in approved_private_ips:
                return canonical
            raise_security_error('ssrf')
        if not addr.is_global or addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified or addr.is_reserved:
            raise_security_error('ssrf')
        return canonical

    # IPv4 checks.
    if any(addr in net for net in _IPV4_BLOCKED_NETS):
        raise_security_error('ssrf')
    if any(addr in net for net in _IPV4_PRIVATE_NETS):
        if canonical in approved_private_ips:
            return canonical
        raise_security_error('ssrf')
    if not addr.is_global or addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified or addr.is_reserved:
        raise_security_error('ssrf')
    return canonical


def _looks_like_alternate_ip_host(host: str) -> bool:
    """Detect decimal, hex, octal, or shorthand IPv4 hostnames (e.g. 2130706433, 0x7f000001, 127.1)."""
    if not host:
        return True
    # Pure digits or hex literal.
    if host.isdigit() or host.startswith('0x'):
        return True
    parts = host.split('.')
    if len(parts) <= 4 and all(
        p and (p.isdigit() or (p.startswith('0x') and all(c in '0123456789abcdef' for c in p[2:])))
        for p in parts
    ):
        return True
    return False


def _validate_canonical_hostname(host: str) -> None:
    if type(host) is not str or not host or len(host) > 253:
        raise_security_error('allowlist')
    if host != host.lower() or not host.isascii() or host.endswith('.') or host.startswith('.'):
        raise_security_error('allowlist')
    if host == 'localhost' or host.endswith('.localhost'):
        raise_security_error('ssrf')
    if _looks_like_alternate_ip_host(host):
        raise_security_error('ssrf')
    # Reject raw IP literals as hostnames in allowlist rules.
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise_security_error('ssrf')
    labels = host.split('.')
    if len(labels) < 2 or not any(c.isalpha() for c in labels[-1]):
        raise_security_error('allowlist')
    if any(not _HOST_LABEL_RE.fullmatch(label) for label in labels):
        raise_security_error('allowlist')


def _validate_canonical_path(path: str) -> None:
    if type(path) is not str or not path.startswith('/') or len(path) > 512:
        raise_security_error('allowlist')
    if any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in path):
        raise_security_error('allowlist')
    if '\\' in path or '?' in path or '#' in path or '%' in path or '//' in path:
        raise_security_error('allowlist')
    segments = path.split('/')[1:]
    if any(seg in ('.', '..') for seg in segments):
        raise_security_error('allowlist')


@dataclass(frozen=True)
class EndpointRule:
    """Explicit instance-level destination allowlist entry."""

    approval_id: str
    host: str
    port: int = 443
    scheme: str = 'https'
    allowed_paths: frozenset[str] = frozenset({'/v1/chat/completions'})
    approved_private_ips: frozenset[str] = frozenset()
    require_tls: bool = True

    def validate(self) -> None:
        if not _is_valid_uuid(self.approval_id):
            raise_security_error('configuration')
        if type(self.require_tls) is not bool or not self.require_tls:
            raise_security_error('configuration')
        if type(self.scheme) is not str or self.scheme != 'https':
            raise_security_error('configuration')
        if type(self.port) is not int or not 1 <= self.port <= 65535:
            raise_security_error('configuration')
        _validate_canonical_hostname(self.host)
        if type(self.allowed_paths) is not frozenset or not self.allowed_paths:
            raise_security_error('configuration')
        for path in self.allowed_paths:
            _validate_canonical_path(path)
        if type(self.approved_private_ips) is not frozenset:
            raise_security_error('configuration')
        for raw_ip in self.approved_private_ips:
            addr = _parse_strict_ip(raw_ip)
            # Only exact single-host RFC1918/ULA private IPs may be bound;
            # never CIDR ranges, loopback, link-local, metadata, or mapped IPv6.
            if raw_ip != addr.compressed or not _is_explicitly_private_only(addr):
                raise_security_error('configuration')


@dataclass(frozen=True)
class ValidatedEndpoint:
    """Result of strict URL allowlist + injected DNS resolution validation."""

    approval_id: str
    url: str
    scheme: str
    host: str
    port: int
    path: str
    resolved_ips: tuple[str, ...]

    def verify_peer_ip(self, peer_ip: str) -> str:
        """Connection-time DNS rebinding guard: peer IP must match validated resolution."""
        addr = _parse_strict_ip(peer_ip)
        canonical = addr.compressed
        if canonical not in self.resolved_ips:
            raise_security_error('ssrf')
        return canonical


def reject_redirect(status_code: int, headers: Mapping[str, str] | None = None) -> None:
    """Reject HTTP redirects outright so credentials and traffic never cross origins."""
    if type(status_code) is not int or not 100 <= status_code <= 599:
        raise_security_error('redirect')
    if 300 <= status_code <= 399:
        raise_security_error('redirect')
    if headers is not None:
        if not isinstance(headers, Mapping):
            raise_security_error('redirect')
        for key in headers:
            if isinstance(key, str) and key.lower() == 'location':
                raise_security_error('redirect')


class EndpointAllowlist:
    """Pure SSRF & destination allowlist validator using an injected DNS resolver.

    Never imports ``socket`` or performs live DNS resolution.
    """

    def __init__(self, rules: Iterable[EndpointRule], *, trust_env: bool = False) -> None:
        if type(trust_env) is not bool or trust_env is not False:
            raise_security_error('configuration')
        by_id: dict[str, EndpointRule] = {}
        for rule in rules:
            if type(rule) is not EndpointRule:
                raise_security_error('configuration')
            rule.validate()
            if rule.approval_id in by_id:
                raise_security_error('configuration')
            by_id[rule.approval_id] = rule
        self._rules = by_id

    @property
    def approval_ids(self) -> frozenset[str]:
        return frozenset(self._rules)

    def get_rule(self, approval_id: str) -> EndpointRule | None:
        return self._rules.get(approval_id)

    def validate_url(
        self,
        url: str,
        *,
        approval_id: str,
        resolver: ResolverFn,
    ) -> ValidatedEndpoint:
        """Validate scheme, host, port, path, smuggling guards, and resolved IPs."""
        if not callable(resolver):
            raise_security_error('configuration')
        if type(url) is not str or not url or len(url) > MAX_URL_LENGTH:
            raise_security_error('allowlist')
        if not url.isascii() or any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F for c in url):
            raise_security_error('allowlist')
        if '\\' in url or '?' in url or '#' in url:
            raise_security_error('allowlist')

        rule = self._rules.get(approval_id)
        if rule is None:
            raise_security_error('allowlist')

        try:
            parts = urlsplit(url)
        except ValueError:
            raise_security_error('allowlist')

        # Reject credentials-in-URL and any '@' in netloc.
        if parts.username is not None or parts.password is not None or '@' in parts.netloc:
            raise_security_error('allowlist')
        if parts.query or parts.fragment:
            raise_security_error('allowlist')
        if parts.scheme != rule.scheme or parts.scheme != 'https':
            raise_security_error('allowlist')

        # Reject raw bracketed IPv6 literals or alternate IP forms before host matching.
        if '[' in parts.netloc or ']' in parts.netloc:
            raise_security_error('ssrf')

        try:
            explicit_port = parts.port
        except ValueError:
            raise_security_error('allowlist')

        host = parts.hostname or ''
        if not host:
            raise_security_error('allowlist')
        if _looks_like_alternate_ip_host(host):
            raise_security_error('ssrf')
        try:
            ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            raise_security_error('ssrf')

        if host != rule.host:
            raise_security_error('allowlist')

        effective_port = 443 if explicit_port is None else explicit_port
        if effective_port != rule.port:
            raise_security_error('allowlist')

        # Verify canonical URL string (prevents uppercase host, ':0443', trailing dot, etc.).
        expected_netloc = host if (explicit_port is None and rule.port == 443) else f'{host}:{effective_port}'
        if parts.netloc != expected_netloc:
            raise_security_error('allowlist')

        _validate_canonical_path(parts.path)
        if parts.path not in rule.allowed_paths:
            raise_security_error('allowlist')

        canonical_url = f'{rule.scheme}://{expected_netloc}{parts.path}'
        if url != canonical_url:
            raise_security_error('allowlist')

        # Resolve through injected pure resolver only; detach any callback exception.
        raw_ips: Any = None
        fail_code: str | None = None
        try:
            raw_ips = resolver(host, effective_port)
        except SecurityError as error:
            fail_code = _extract_safe_code(error, 'ssrf')
        except Exception:
            fail_code = 'callback_error'
        if fail_code is not None:
            raw_ips = None
            resolver = None  # type: ignore[assignment]
            raise_security_error(fail_code)

        if isinstance(raw_ips, (str, bytes, bytearray)) or not isinstance(raw_ips, Sequence) or len(raw_ips) == 0:
            raise_security_error('ssrf')

        validated_ips: list[str] = []
        for candidate in raw_ips:
            canonical_ip = validate_resolved_ip(
                candidate,
                approved_private_ips=rule.approved_private_ips,
            )
            if canonical_ip not in validated_ips:
                validated_ips.append(canonical_ip)

        return ValidatedEndpoint(
            approval_id=approval_id,
            url=canonical_url,
            scheme=rule.scheme,
            host=host,
            port=effective_port,
            path=parts.path,
            resolved_ips=tuple(validated_ips),
        )


# ---------------------------------------------------------------------------
# (b) Secret-custody envelope interface (no custom crypto)
# ---------------------------------------------------------------------------

def validate_key_id(key_id: Any) -> str:
    """Validate KMS / wrapping key identifier; reject empty, weak, or inline values."""
    if type(key_id) is not str or not key_id or not _KEY_ID_RE.fullmatch(key_id):
        raise_security_error('custody')
    lowered = key_id.lower()
    if any(lowered.startswith(prefix) for prefix in _COLOCATED_KEY_PREFIXES):
        raise_security_error('colocation')
    if len(set(lowered)) <= 2:
        raise_security_error('custody')
    tokens = [tok for tok in re.split(r'[^a-z0-9]+', lowered) if tok]
    if not tokens or all(tok in _WEAK_KEY_ID_TOKENS for tok in tokens):
        raise_security_error('custody')
    if lowered in _WEAK_KEY_ID_TOKENS:
        raise_security_error('custody')
    return key_id


def _normalize_location(location: Any) -> str:
    if type(location) is not str:
        raise_security_error('colocation')
    cleaned = location.strip().lower().rstrip('/')
    if not cleaned or any(c.isspace() for c in cleaned):
        raise_security_error('colocation')
    return cleaned


def _location_domain(normalized: str) -> str:
    if '://' in normalized:
        scheme, rest = normalized.split('://', 1)
        authority = rest.split('/', 1)[0]
        return f'{scheme}://{authority}'
    if ':' in normalized:
        return normalized.split(':', 1)[0]
    return normalized


def validate_custody_separation(ciphertext_location: str, wrapping_key_location: str) -> None:
    """Reject co-located ciphertext and wrapping-key custody boundaries."""
    ct_loc = _normalize_location(ciphertext_location)
    wk_loc = _normalize_location(wrapping_key_location)

    if wk_loc in _COLOCATED_LOCATIONS:
        raise_security_error('colocation')
    if any(wk_loc.startswith(prefix) for prefix in _COLOCATED_KEY_PREFIXES):
        raise_security_error('colocation')
    if ct_loc == wk_loc:
        raise_security_error('colocation')
    if ct_loc.startswith(wk_loc + '/') or wk_loc.startswith(ct_loc + '/'):
        raise_security_error('colocation')
    if _location_domain(ct_loc) == _location_domain(wk_loc):
        raise_security_error('colocation')


@dataclass(frozen=True)
class SecretMetadata:
    """Versioned secret metadata safe for UI, API, and health surfaces (zero plaintext)."""

    secret_id: str
    key_id: str
    version: int
    present: bool
    rotated_at: str | None = None
    revoked: bool = False
    revoked_at: str | None = None

    def validate(self) -> None:
        if not _is_valid_uuid(self.secret_id):
            raise_security_error('custody')
        validate_key_id(self.key_id)
        if type(self.version) is not int or self.version < 1:
            raise_security_error('custody')
        if type(self.present) is not bool or type(self.revoked) is not bool:
            raise_security_error('custody')
        if self.rotated_at is not None and not _is_valid_iso_utc(self.rotated_at):
            raise_security_error('custody')
        if self.revoked_at is not None and not _is_valid_iso_utc(self.revoked_at):
            raise_security_error('custody')

    def to_public_dict(self) -> dict[str, Any]:
        return {
            'secret_id': self.secret_id,
            'key_id': self.key_id,
            'version': self.version,
            'present': self.present and not self.revoked,
            'rotated_at': self.rotated_at,
            'revoked': self.revoked,
            'revoked_at': self.revoked_at,
        }


@dataclass(frozen=True)
class WrappedSecretEnvelope:
    """Opaque wrapped-secret carrier; omits ciphertext from str/repr/metadata."""

    secret_id: str
    key_id: str
    version: int
    ciphertext: bytes = field(repr=False)
    aad: tuple[tuple[str, str], ...]
    ciphertext_location: str
    wrapping_key_location: str
    rotated_at: str | None = None
    revoked: bool = False
    revoked_at: str | None = None

    def validate(self) -> None:
        if not _is_valid_uuid(self.secret_id):
            raise_security_error('custody')
        validate_key_id(self.key_id)
        validate_custody_separation(self.ciphertext_location, self.wrapping_key_location)
        if type(self.version) is not int or self.version < 1:
            raise_security_error('custody')
        if type(self.ciphertext) is not bytes or not self.ciphertext:
            raise_security_error('custody')
        if type(self.aad) is not tuple or any(
            type(item) is not tuple or len(item) != 2 or type(item[0]) is not str or type(item[1]) is not str
            for item in self.aad
        ):
            raise_security_error('custody')
        if type(self.revoked) is not bool:
            raise_security_error('custody')
        if self.rotated_at is not None and not _is_valid_iso_utc(self.rotated_at):
            raise_security_error('custody')
        if self.revoked_at is not None and not _is_valid_iso_utc(self.revoked_at):
            raise_security_error('custody')

    def aad_dict(self) -> dict[str, str]:
        return dict(self.aad)

    def metadata(self) -> SecretMetadata:
        return SecretMetadata(
            secret_id=self.secret_id,
            key_id=self.key_id,
            version=self.version,
            present=bool(self.ciphertext) and not self.revoked,
            rotated_at=self.rotated_at,
            revoked=self.revoked,
            revoked_at=self.revoked_at,
        )

    def __repr__(self) -> str:
        return (
            f'WrappedSecretEnvelope(secret_id={self.secret_id!r}, '
            f'key_id={self.key_id!r}, version={self.version!r}, revoked={self.revoked!r})'
        )

    def __str__(self) -> str:
        return self.__repr__()


def _scrub_bytearray(buffer: bytearray) -> None:
    """Zero-fill and clear a mutable bytearray in place."""
    for index in range(len(buffer)):
        buffer[index] = 0
    buffer.clear()


class BoundedPlaintext:
    """Context manager holding a mutable bytearray scrubbed unconditionally on exit.

    Scrubs the Python ``bytearray`` buffer in place on normal exit and on any
    exception (including ``BaseException``). Note: CPython/OS heap zeroization
    of immutable copies created outside this wrapper is not claimed.
    """

    def __init__(self, initial: bytearray) -> None:
        if type(initial) is not bytearray or not 1 <= len(initial) <= MAX_PLAINTEXT_BYTES:
            if type(initial) is bytearray:
                _scrub_bytearray(initial)
            raise_security_error('custody')
        self._buffer: bytearray = initial
        self._entered = False
        self._scrubbed = False
        self._views: list[memoryview] = []

    @property
    def is_scrubbed(self) -> bool:
        return self._scrubbed

    def __enter__(self) -> BoundedPlaintext:
        if self._scrubbed or self._entered:
            raise_security_error('custody')
        self._entered = True
        return self

    def view(self) -> memoryview:
        """Return a read-only memoryview valid only while inside the context."""
        if not self._entered or self._scrubbed:
            raise_security_error('custody')
        mv = memoryview(self._buffer).toreadonly()
        self._views.append(mv)
        return mv

    def buffer(self) -> bytearray:
        """Direct access to the bounded mutable buffer while active (tests/adapters)."""
        if not self._entered or self._scrubbed:
            raise_security_error('custody')
        return self._buffer

    def scrub(self) -> None:
        if not self._scrubbed:
            for mv in self._views:
                try:
                    mv.release()
                except Exception:
                    pass
            self._views.clear()
            _scrub_bytearray(self._buffer)
            self._scrubbed = True

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.scrub()

    def __repr__(self) -> str:
        return f'<BoundedPlaintext {REDACTED}>'

    def __str__(self) -> str:
        return f'<BoundedPlaintext {REDACTED}>'


@dataclass(frozen=True)
class WrapResult:
    """Output of an external KMS / envelope-encryption wrap or rotate call."""

    ciphertext: bytes = field(repr=False)
    key_id: str

    def __repr__(self) -> str:
        return f'WrapResult(key_id={self.key_id!r}, ciphertext={REDACTED})'


@runtime_checkable
class EnvelopeKmsPort(Protocol):
    """Typed pluggable port for maintained authenticated-encryption / KMS backends.

    No custom cryptography is implemented in this module. Production adapters
    must bind an independently controlled wrapping key / KMS service.
    """

    def wrap(self, *, plaintext: bytearray, key_id: str, aad: Mapping[str, str]) -> WrapResult: ...

    def unwrap(self, *, ciphertext: bytes, key_id: str, aad: Mapping[str, str]) -> bytearray: ...

    def rotate(
        self,
        *,
        ciphertext: bytes,
        old_key_id: str,
        new_key_id: str,
        aad: Mapping[str, str],
    ) -> WrapResult: ...

    def revoke(self, *, secret_id: str, key_id: str, version: int) -> None: ...


class SecretCustodyService:
    """Orchestrates pluggable KMS wrap/unwrap/rotate/revoke with fail-closed custody guards."""

    def __init__(
        self,
        kms: EnvelopeKmsPort,
        *,
        ciphertext_location: str,
        wrapping_key_location: str,
        audit_sink: Callable[[AuditRecord], None] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if not isinstance(kms, EnvelopeKmsPort):
            raise_security_error('configuration')
        validate_custody_separation(ciphertext_location, wrapping_key_location)
        if audit_sink is not None and not callable(audit_sink):
            raise_security_error('configuration')
        if not callable(clock):
            raise_security_error('configuration')
        self._kms = kms
        self._ciphertext_location = ciphertext_location
        self._wrapping_key_location = wrapping_key_location
        self._audit_sink = audit_sink
        self._clock = clock
        self._revoked_versions: set[tuple[str, int]] = set()
        self._revoked_secrets: set[str] = set()

    def _emit_audit(
        self,
        *,
        action: str,
        outcome: str,
        reason_code: str,
        secret_id: str | None = None,
        key_id: str | None = None,
        secret_version: int | None = None,
    ) -> AuditRecord:
        try:
            timestamp = float(self._clock())
        except Exception:
            raise_security_error('audit')
        record = AuditRecord(
            event_id=str(uuid4()),
            timestamp=timestamp,
            action=action,
            outcome=outcome,
            reason_code=reason_code,
            secret_id=secret_id,
            key_id=key_id,
            secret_version=secret_version,
        )
        record.validate()
        if self._audit_sink is not None:
            failed = False
            try:
                self._audit_sink(record)
            except Exception:
                failed = True
            if failed:
                raise_security_error('audit')
        return record

    def _is_revoked(self, envelope: WrappedSecretEnvelope) -> bool:
        return (
            envelope.revoked
            or envelope.secret_id in self._revoked_secrets
            or (envelope.secret_id, envelope.version) in self._revoked_versions
        )

    def wrap_secret(
        self,
        *,
        secret_id: str,
        plaintext: bytearray,
        key_id: str,
        aad: Mapping[str, str],
        version: int = 1,
        rotated_at: str | None = None,
    ) -> tuple[WrappedSecretEnvelope, SecretMetadata]:
        """Wrap a mutable plaintext buffer via KMS and scrub the input buffer unconditionally."""
        if type(plaintext) is not bytearray:
            raise_security_error('custody')
        result: WrapResult | None = None
        fail_code: str | None = None
        try:
            if not _is_valid_uuid(secret_id):
                raise_security_error('custody')
            if type(version) is not int or version < 1:
                raise_security_error('custody')
            if rotated_at is not None and not _is_valid_iso_utc(rotated_at):
                raise_security_error('custody')
            validate_key_id(key_id)
            if not 1 <= len(plaintext) <= MAX_PLAINTEXT_BYTES:
                raise_security_error('custody')
            if not isinstance(aad, Mapping) or any(
                type(k) is not str or type(v) is not str or _is_sensitive_key(k)
                for k, v in aad.items()
            ):
                raise_security_error('custody')

            aad_items = tuple(sorted((k, v) for k, v in aad.items()))
            try:
                result = self._kms.wrap(plaintext=plaintext, key_id=key_id, aad=dict(aad_items))
            except SecurityError as error:
                fail_code = _extract_safe_code(error, 'custody')
            except Exception:
                fail_code = 'custody'
        finally:
            # Scrub immediately after the KMS call and before any audit work.
            _scrub_bytearray(plaintext)

        if fail_code is not None:
            self._emit_audit(
                action='secret_wrap', outcome='error', reason_code=fail_code,
                secret_id=secret_id, key_id=key_id, secret_version=version,
            )
            result = None
            raise_security_error(fail_code)

        if type(result) is not WrapResult or type(result.ciphertext) is not bytes or not result.ciphertext:
            raise_security_error('custody')
        validate_key_id(result.key_id)

        envelope = WrappedSecretEnvelope(
            secret_id=secret_id,
            key_id=result.key_id,
            version=version,
            ciphertext=result.ciphertext,
            aad=aad_items,
            ciphertext_location=self._ciphertext_location,
            wrapping_key_location=self._wrapping_key_location,
            rotated_at=rotated_at,
            revoked=False,
            revoked_at=None,
        )
        envelope.validate()
        self._emit_audit(
            action='secret_wrap', outcome='allow', reason_code='ok',
            secret_id=secret_id, key_id=envelope.key_id, secret_version=version,
        )
        return envelope, envelope.metadata()

    @contextmanager
    def unwrap_secret(self, envelope: WrappedSecretEnvelope) -> Iterator[BoundedPlaintext]:
        """Unwrap into a BoundedPlaintext scrubbed unconditionally on exit or error."""
        if type(envelope) is not WrappedSecretEnvelope:
            raise_security_error('custody')
        envelope.validate()
        if self._is_revoked(envelope):
            self._emit_audit(
                action='secret_unwrap', outcome='deny', reason_code='revoked',
                secret_id=envelope.secret_id, key_id=envelope.key_id, secret_version=envelope.version,
            )
            raise_security_error('revoked')

        raw_buf: Any = None
        fail_code: str | None = None
        try:
            raw_buf = self._kms.unwrap(
                ciphertext=envelope.ciphertext,
                key_id=envelope.key_id,
                aad=envelope.aad_dict(),
            )
        except SecurityError as error:
            fail_code = _extract_safe_code(error, 'custody')
        except Exception:
            fail_code = 'custody'

        if fail_code is not None:
            if isinstance(raw_buf, bytearray):
                _scrub_bytearray(raw_buf)
            raw_buf = None
            self._emit_audit(
                action='secret_unwrap', outcome='error', reason_code=fail_code,
                secret_id=envelope.secret_id, key_id=envelope.key_id, secret_version=envelope.version,
            )
            raise_security_error(fail_code)

        if type(raw_buf) is not bytearray or not 1 <= len(raw_buf) <= MAX_PLAINTEXT_BYTES:
            if type(raw_buf) is bytearray:
                _scrub_bytearray(raw_buf)
            raw_buf = None
            raise_security_error('custody')

        bounded = BoundedPlaintext(raw_buf)
        raw_buf = None
        with bounded as active:
            self._emit_audit(
                action='secret_unwrap', outcome='allow', reason_code='ok',
                secret_id=envelope.secret_id, key_id=envelope.key_id, secret_version=envelope.version,
            )
            yield active

    def rotate_secret(
        self,
        envelope: WrappedSecretEnvelope,
        *,
        new_key_id: str,
        rotated_at: str,
    ) -> tuple[WrappedSecretEnvelope, SecretMetadata]:
        """Re-wrap under a validated wrapping key, incrementing version and superseding old version."""
        if type(envelope) is not WrappedSecretEnvelope:
            raise_security_error('custody')
        envelope.validate()
        validate_key_id(new_key_id)
        if not _is_valid_iso_utc(rotated_at):
            raise_security_error('custody')
        if new_key_id == envelope.key_id:
            raise_security_error('custody')
        if self._is_revoked(envelope):
            self._emit_audit(
                action='secret_rotate', outcome='deny', reason_code='revoked',
                secret_id=envelope.secret_id, key_id=envelope.key_id, secret_version=envelope.version,
            )
            raise_security_error('revoked')

        result: WrapResult | None = None
        fail_code: str | None = None
        try:
            result = self._kms.rotate(
                ciphertext=envelope.ciphertext,
                old_key_id=envelope.key_id,
                new_key_id=new_key_id,
                aad=envelope.aad_dict(),
            )
        except SecurityError as error:
            fail_code = _extract_safe_code(error, 'custody')
        except Exception:
            fail_code = 'custody'

        if fail_code is not None:
            result = None
            self._emit_audit(
                action='secret_rotate', outcome='error', reason_code=fail_code,
                secret_id=envelope.secret_id, key_id=new_key_id, secret_version=envelope.version + 1,
            )
            raise_security_error(fail_code)

        if type(result) is not WrapResult or type(result.ciphertext) is not bytes or not result.ciphertext:
            raise_security_error('custody')
        validate_key_id(result.key_id)
        if result.key_id != new_key_id:
            raise_security_error('custody')

        rotated = WrappedSecretEnvelope(
            secret_id=envelope.secret_id,
            key_id=result.key_id,
            version=envelope.version + 1,
            ciphertext=result.ciphertext,
            aad=envelope.aad,
            ciphertext_location=envelope.ciphertext_location,
            wrapping_key_location=envelope.wrapping_key_location,
            rotated_at=rotated_at,
            revoked=False,
            revoked_at=None,
        )
        rotated.validate()
        self._emit_audit(
            action='secret_rotate', outcome='allow', reason_code='ok',
            secret_id=rotated.secret_id, key_id=rotated.key_id, secret_version=rotated.version,
        )
        # Commit supersession only after validation and audit succeed so a
        # transient audit failure leaves the original version usable for retry.
        self._revoked_versions.add((envelope.secret_id, envelope.version))
        return rotated, rotated.metadata()

    def revoke_secret(
        self,
        envelope: WrappedSecretEnvelope,
        *,
        revoked_at: str,
    ) -> tuple[WrappedSecretEnvelope, SecretMetadata]:
        """Revoke a secret so current and restored pre-revocation envelopes fail closed."""
        if type(envelope) is not WrappedSecretEnvelope:
            raise_security_error('custody')
        envelope.validate()
        if not _is_valid_iso_utc(revoked_at):
            raise_security_error('custody')

        fail_code: str | None = None
        try:
            self._kms.revoke(
                secret_id=envelope.secret_id,
                key_id=envelope.key_id,
                version=envelope.version,
            )
        except SecurityError as error:
            fail_code = _extract_safe_code(error, 'custody')
        except Exception:
            fail_code = 'custody'

        if fail_code is not None:
            self._emit_audit(
                action='secret_revoke', outcome='error', reason_code=fail_code,
                secret_id=envelope.secret_id, key_id=envelope.key_id, secret_version=envelope.version,
            )
            raise_security_error(fail_code)

        self._revoked_secrets.add(envelope.secret_id)
        self._revoked_versions.add((envelope.secret_id, envelope.version))
        revoked_env = WrappedSecretEnvelope(
            secret_id=envelope.secret_id,
            key_id=envelope.key_id,
            version=envelope.version,
            ciphertext=envelope.ciphertext,
            aad=envelope.aad,
            ciphertext_location=envelope.ciphertext_location,
            wrapping_key_location=envelope.wrapping_key_location,
            rotated_at=envelope.rotated_at,
            revoked=True,
            revoked_at=revoked_at,
        )
        self._emit_audit(
            action='secret_revoke', outcome='allow', reason_code='ok',
            secret_id=revoked_env.secret_id, key_id=revoked_env.key_id, secret_version=revoked_env.version,
        )
        return revoked_env, revoked_env.metadata()

    def health_metadata(self, envelopes: Iterable[WrappedSecretEnvelope]) -> dict[str, Any]:
        """Secret-free custody status summary suitable for health/settings APIs."""
        items: list[dict[str, Any]] = []
        for env in envelopes:
            if type(env) is not WrappedSecretEnvelope:
                raise_security_error('custody')
            meta = env.metadata()
            pub = meta.to_public_dict()
            if self._is_revoked(env):
                pub['revoked'] = True
                pub['present'] = False
            items.append(pub)
        return {
            'custody_separated': True,
            'total_secrets': len(items),
            'active_secrets': sum(1 for item in items if item['present'] and not item['revoked']),
            'secrets': items,
        }


# ---------------------------------------------------------------------------
# (c) Multi-layer egress consent & slot gate + secret-free audit record
# ---------------------------------------------------------------------------

class ConnectorSlot(str, Enum):
    CHAT_AGENT = 'chat_agent'
    WIKI_EXTRACTION = 'wiki_extraction'
    OPTIONAL_EMBEDDING = 'optional_embedding'


class SlotState(str, Enum):
    DISABLED = 'disabled'
    ENABLED = 'enabled'


SLOT_PURPOSES: Mapping[ConnectorSlot, str] = {
    ConnectorSlot.CHAT_AGENT: 'chat',
    ConnectorSlot.WIKI_EXTRACTION: 'wiki-extraction',
    ConnectorSlot.OPTIONAL_EMBEDDING: 'embedding',
}

AUDIT_ACTIONS = frozenset({
    'egress_check',
    'secret_wrap',
    'secret_unwrap',
    'secret_rotate',
    'secret_revoke',
    'endpoint_validate',
    'dialect_check',
    'jev_validate',
})

AUDIT_OUTCOMES = frozenset({'allow', 'deny', 'error'})


def default_slot_states() -> dict[ConnectorSlot, SlotState]:
    """Every A2 connector slot starts DISABLED by default."""
    return {slot: SlotState.DISABLED for slot in ConnectorSlot}


@dataclass(frozen=True)
class AuditRecord:
    """Secret-free, content-free structured audit record."""

    event_id: str
    timestamp: float
    action: str
    outcome: str
    reason_code: str
    workspace_id: str | None = None
    slot: str | None = None
    purpose: str | None = None
    destination_approval_id: str | None = None
    source_ids: tuple[str, ...] = ()
    secret_id: str | None = None
    key_id: str | None = None
    secret_version: int | None = None
    policy_version: int | None = None
    consent_version: int | None = None

    def validate(self) -> None:
        if not _is_valid_uuid(self.event_id):
            raise_security_error('audit')
        if type(self.timestamp) not in (int, float) or not math.isfinite(self.timestamp):
            raise_security_error('audit')
        if self.action not in AUDIT_ACTIONS or self.outcome not in AUDIT_OUTCOMES:
            raise_security_error('audit')
        if self.reason_code != 'ok' and self.reason_code not in SecurityError.CODES:
            raise_security_error('audit')
        for maybe_uuid in (self.workspace_id, self.destination_approval_id, self.secret_id):
            if maybe_uuid is not None and not _is_valid_uuid(maybe_uuid):
                raise_security_error('audit')
        if type(self.source_ids) is not tuple or any(not _is_valid_uuid(sid) for sid in self.source_ids):
            raise_security_error('audit')
        if self.key_id is not None:
            validate_key_id(self.key_id)

    def to_dict(self) -> dict[str, Any]:
        return {
            'event_id': self.event_id,
            'timestamp': self.timestamp,
            'action': self.action,
            'outcome': self.outcome,
            'reason_code': self.reason_code,
            'workspace_id': self.workspace_id,
            'slot': self.slot,
            'purpose': self.purpose,
            'destination_approval_id': self.destination_approval_id,
            'source_ids': list(self.source_ids),
            'secret_id': self.secret_id,
            'key_id': self.key_id,
            'secret_version': self.secret_version,
            'policy_version': self.policy_version,
            'consent_version': self.consent_version,
        }


@dataclass(frozen=True)
class SourceRef:
    """Content-free canonical source identity (UUID + revision + UTF-8 SHA-256)."""

    source_id: str
    revision: int
    content_sha256: str

    def validate(self) -> None:
        if not _is_valid_uuid(self.source_id):
            raise_security_error('configuration')
        if type(self.revision) is not int or self.revision < 1:
            raise_security_error('configuration')
        if type(self.content_sha256) is not str or not _SHA256_RE.fullmatch(self.content_sha256):
            raise_security_error('configuration')


@dataclass(frozen=True)
class InstanceDestinationApproval:
    """Layer 1: instance administrator destination approval (defaults OFF)."""

    approval_id: str
    destination_url: str
    approved: bool = False
    revoked: bool = False
    allowed_slots: frozenset[ConnectorSlot] = frozenset()
    policy_version: int = 1
    expires_at: float = 0.0

    def is_active_for(self, *, slot: ConnectorSlot, destination_url: str, now: float) -> bool:
        return (
            _is_valid_uuid(self.approval_id)
            and self.approved is True
            and self.revoked is False
            and type(self.allowed_slots) is frozenset
            and slot in self.allowed_slots
            and self.destination_url == destination_url
            and type(self.policy_version) is int
            and self.policy_version >= 1
            and type(self.expires_at) in (int, float)
            and math.isfinite(self.expires_at)
            and now < self.expires_at
        )


@dataclass(frozen=True)
class WorkspaceSlotConfig:
    """Layer 2: explicit workspace slot enablement (every slot defaults DISABLED)."""

    workspace_id: str
    slot: ConnectorSlot
    state: SlotState = SlotState.DISABLED
    destination_approval_id: str = ''
    model_name: str = ''
    revoked: bool = False
    config_version: int = 1

    def is_enabled_for(
        self,
        *,
        workspace_id: str,
        slot: ConnectorSlot,
        destination_approval_id: str,
        model_name: str,
    ) -> bool:
        return (
            _is_valid_uuid(self.workspace_id)
            and self.workspace_id == workspace_id
            and self.slot is slot
            and self.state is SlotState.ENABLED
            and self.revoked is False
            and _is_valid_uuid(self.destination_approval_id)
            and self.destination_approval_id == destination_approval_id
            and bool(self.model_name)
            and self.model_name == model_name
            and type(self.config_version) is int
            and self.config_version >= 1
        )


@dataclass(frozen=True)
class SourceEgressConsent:
    """Layer 3: explicit per-source/purpose egress consent (defaults OFF)."""

    workspace_id: str
    source_id: str
    source_revision: int
    content_sha256: str
    slot: ConnectorSlot
    purpose: str
    destination_approval_id: str
    model_name: str
    policy_version: int
    consent_version: int
    expires_at: float
    granted: bool = False
    revoked: bool = False
    explicit_confirmation: str = ''

    def matches(
        self,
        *,
        workspace_id: str,
        source: SourceRef,
        slot: ConnectorSlot,
        purpose: str,
        destination_approval_id: str,
        model_name: str,
        policy_version: int,
        now: float,
    ) -> bool:
        return (
            self.granted is True
            and self.revoked is False
            and self.explicit_confirmation == 'ALLOW_SOURCE_EGRESS'
            and self.workspace_id == workspace_id
            and self.source_id == source.source_id
            and self.source_revision == source.revision
            and self.content_sha256 == source.content_sha256
            and self.slot is slot
            and self.purpose == purpose
            and self.destination_approval_id == destination_approval_id
            and self.model_name == model_name
            and type(self.policy_version) is int
            and self.policy_version == policy_version
            and type(self.consent_version) is int
            and self.consent_version >= 1
            and type(self.expires_at) in (int, float)
            and math.isfinite(self.expires_at)
            and now < self.expires_at
        )


@dataclass(frozen=True)
class EgressRequest:
    """Input to the multi-layer A2 egress consent and slot gate."""

    workspace_id: str
    slot: ConnectorSlot
    purpose: str
    destination_approval_id: str
    destination_url: str
    model_name: str
    sources: tuple[SourceRef, ...]

    def validate(self) -> None:
        if not _is_valid_uuid(self.workspace_id):
            raise_security_error('configuration')
        if not isinstance(self.slot, ConnectorSlot):
            raise_security_error('configuration')
        if self.purpose != SLOT_PURPOSES[self.slot]:
            raise_security_error('consent')
        if not _is_valid_uuid(self.destination_approval_id):
            raise_security_error('configuration')
        if type(self.model_name) is not str or not _MODEL_NAME_RE.fullmatch(self.model_name):
            raise_security_error('configuration')
        if (
            type(self.sources) is not tuple
            or not 1 <= len(self.sources) <= MAX_SOURCES_PER_REQUEST
            or any(type(s) is not SourceRef for s in self.sources)
        ):
            raise_security_error('configuration')
        seen: set[str] = set()
        for source in self.sources:
            source.validate()
            if source.source_id in seen:
                raise_security_error('configuration')
            seen.add(source.source_id)


@dataclass(frozen=True)
class EgressDecision:
    """Outcome of an A2 egress gate evaluation."""

    allowed: bool
    reason_code: str
    a1_local_operation_preserved: bool
    validated_endpoint: ValidatedEndpoint | None
    audit_record: AuditRecord


LiveAuthorizerFn = Callable[[EgressRequest, ValidatedEndpoint], bool]


class EgressGate:
    """Multi-layer A2 egress gate: instance approval + workspace slot + source consent.

    All slots default DISABLED. Any disabled, missing, expired, revoked,
    unallowlisted, or callback-error state fails closed with zero outbound calls
    while preserving local A1 operation.
    """

    def __init__(
        self,
        *,
        allowlist: EndpointAllowlist,
        resolver: ResolverFn,
        live_authorizer: LiveAuthorizerFn | None = None,
        audit_sink: Callable[[AuditRecord], None] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if type(allowlist) is not EndpointAllowlist or not callable(resolver):
            raise_security_error('configuration')
        if live_authorizer is not None and not callable(live_authorizer):
            raise_security_error('configuration')
        if audit_sink is not None and not callable(audit_sink):
            raise_security_error('configuration')
        if not callable(clock):
            raise_security_error('configuration')
        self._allowlist = allowlist
        self._resolver = resolver
        self._live_authorizer = live_authorizer
        self._audit_sink = audit_sink
        self._clock = clock
        self._default_slots = default_slot_states()

    @property
    def default_slots(self) -> Mapping[ConnectorSlot, SlotState]:
        return dict(self._default_slots)

    def _emit_audit(
        self,
        *,
        request: EgressRequest | None,
        outcome: str,
        reason_code: str,
        policy_version: int | None = None,
        consent_version: int | None = None,
    ) -> AuditRecord:
        try:
            timestamp = float(self._clock())
        except Exception:
            raise_security_error('audit')
        record = AuditRecord(
            event_id=str(uuid4()),
            timestamp=timestamp,
            action='egress_check',
            outcome=outcome,
            reason_code=reason_code,
            workspace_id=request.workspace_id if request and _is_valid_uuid(request.workspace_id) else None,
            slot=request.slot.value if request and isinstance(request.slot, ConnectorSlot) else None,
            purpose=request.purpose if request and type(request.purpose) is str else None,
            destination_approval_id=(
                request.destination_approval_id
                if request and _is_valid_uuid(request.destination_approval_id)
                else None
            ),
            source_ids=(
                tuple(s.source_id for s in request.sources if type(s) is SourceRef and _is_valid_uuid(s.source_id))
                if request and type(request.sources) is tuple
                else ()
            ),
            policy_version=policy_version,
            consent_version=consent_version,
        )
        record.validate()
        if self._audit_sink is not None:
            failed = False
            try:
                self._audit_sink(record)
            except Exception:
                failed = True
            if failed:
                raise_security_error('audit')
        return record

    def _deny(
        self,
        request: EgressRequest | None,
        code: str,
        *,
        outcome: str = 'deny',
        policy_version: int | None = None,
        consent_version: int | None = None,
    ) -> NoReturn:
        self._emit_audit(
            request=request,
            outcome=outcome,
            reason_code=code,
            policy_version=policy_version,
            consent_version=consent_version,
        )
        request = None
        raise_security_error(code)

    def authorize(
        self,
        request: EgressRequest,
        *,
        instance_approval: InstanceDestinationApproval | None,
        workspace_slot: WorkspaceSlotConfig | None,
        source_consents: Sequence[SourceEgressConsent] | None,
    ) -> EgressDecision:
        """Require ALL three layers + endpoint/SSRF + optional live callback before allowing."""
        if type(request) is not EgressRequest:
            raise_security_error('configuration')
        request.validate()
        try:
            now = float(self._clock())
        except Exception:
            raise_security_error('callback_error')

        # Layer 2: Workspace slot must exist, not be revoked, and be explicitly ENABLED.
        if type(workspace_slot) is not WorkspaceSlotConfig:
            self._deny(request, 'slot_disabled')
        if workspace_slot.revoked:
            self._deny(request, 'revoked')
        if workspace_slot.state is not SlotState.ENABLED:
            self._deny(request, 'slot_disabled')
        if not workspace_slot.is_enabled_for(
            workspace_id=request.workspace_id,
            slot=request.slot,
            destination_approval_id=request.destination_approval_id,
            model_name=request.model_name,
        ):
            self._deny(request, 'slot_disabled')

        # Layer 1: Instance destination approval must exist, be active, non-revoked, and allow this slot.
        if type(instance_approval) is not InstanceDestinationApproval:
            self._deny(request, 'consent')
        if instance_approval.revoked:
            self._deny(request, 'revoked', policy_version=instance_approval.policy_version)
        if (
            instance_approval.approval_id != request.destination_approval_id
            or not instance_approval.is_active_for(
                slot=request.slot,
                destination_url=request.destination_url,
                now=now,
            )
        ):
            self._deny(request, 'consent', policy_version=instance_approval.policy_version)

        # Layer 3: Explicit per-source/purpose egress consent for EVERY source in the request.
        if source_consents is None or isinstance(source_consents, (str, bytes)):
            self._deny(request, 'consent', policy_version=instance_approval.policy_version)
        consent_list = tuple(source_consents)
        if any(type(item) is not SourceEgressConsent for item in consent_list):
            self._deny(request, 'consent', policy_version=instance_approval.policy_version)

        matched_versions: list[int] = []
        for source in request.sources:
            candidates = [c for c in consent_list if c.source_id == source.source_id and c.slot is request.slot]
            if not candidates:
                self._deny(request, 'consent', policy_version=instance_approval.policy_version)
            if any(c.revoked for c in candidates):
                self._deny(request, 'revoked', policy_version=instance_approval.policy_version)
            matched = [
                c for c in candidates
                if c.matches(
                    workspace_id=request.workspace_id,
                    source=source,
                    slot=request.slot,
                    purpose=request.purpose,
                    destination_approval_id=request.destination_approval_id,
                    model_name=request.model_name,
                    policy_version=instance_approval.policy_version,
                    now=now,
                )
            ]
            if not matched:
                self._deny(request, 'consent', policy_version=instance_approval.policy_version)
            matched_versions.append(max(c.consent_version for c in matched))

        min_consent_version = min(matched_versions)

        # Endpoint allowlist + SSRF + injected DNS check (after all local gates).
        validated_endpoint: ValidatedEndpoint | None = None
        endpoint_fail: str | None = None
        try:
            validated_endpoint = self._allowlist.validate_url(
                request.destination_url,
                approval_id=request.destination_approval_id,
                resolver=self._resolver,
            )
        except SecurityError as error:
            endpoint_fail = _extract_safe_code(error, 'ssrf')
        except Exception:
            endpoint_fail = 'ssrf'
        if endpoint_fail is not None or validated_endpoint is None:
            self._deny(
                request,
                endpoint_fail or 'ssrf',
                policy_version=instance_approval.policy_version,
            )

        # Optional live callback check (fail closed on non-True or Exception; preserve BaseException).
        if self._live_authorizer is not None:
            live_ok = False
            cb_fail: str | None = None
            try:
                live_ok = self._live_authorizer(request, validated_endpoint) is True
            except SecurityError as error:
                cb_fail = _extract_safe_code(error, 'callback_error')
            except Exception:
                cb_fail = 'callback_error'
            if cb_fail is not None:
                self._deny(
                    request,
                    cb_fail,
                    outcome='error',
                    policy_version=instance_approval.policy_version,
                    consent_version=min_consent_version,
                )
            if not live_ok:
                self._deny(
                    request,
                    'consent',
                    policy_version=instance_approval.policy_version,
                    consent_version=min_consent_version,
                )

        record = self._emit_audit(
            request=request,
            outcome='allow',
            reason_code='ok',
            policy_version=instance_approval.policy_version,
            consent_version=min_consent_version,
        )
        return EgressDecision(
            allowed=True,
            reason_code='ok',
            a1_local_operation_preserved=True,
            validated_endpoint=validated_endpoint,
            audit_record=record,
        )

    def evaluate_with_a1_fallback(
        self,
        request: EgressRequest,
        *,
        instance_approval: InstanceDestinationApproval | None,
        workspace_slot: WorkspaceSlotConfig | None,
        source_consents: Sequence[SourceEgressConsent] | None,
        invoke: Callable[[ValidatedEndpoint], Any],
        local_a1_fallback: Callable[[], Any],
    ) -> tuple[bool, Any]:
        """Run ``invoke`` only if all gates pass; otherwise preserve local A1 with zero calls.

        Returns ``(used_a2, result)``. ``BaseException`` subclasses propagate untouched.
        """
        if not callable(invoke) or not callable(local_a1_fallback):
            raise_security_error('configuration')
        try:
            decision = self.authorize(
                request,
                instance_approval=instance_approval,
                workspace_slot=workspace_slot,
                source_consents=source_consents,
            )
        except SecurityError:
            return False, local_a1_fallback()
        if not decision.allowed or decision.validated_endpoint is None:
            return False, local_a1_fallback()
        return True, invoke(decision.validated_endpoint)


# ---------------------------------------------------------------------------
# (c2) DNS-rebinding-safe pinned-IP HTTPS request contract
# ---------------------------------------------------------------------------

# Numeric values match stdlib ``ssl.CERT_REQUIRED`` and ``ssl.TLSVersion.TLSv1_2``
# without importing ssl/socket/http into this pure contract module.
_TLS_CERT_REQUIRED = 2
_TLS_VERSION_TLSV1_2 = 0x0303
_PINNED_HTTPS_METHODS = frozenset({'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'})
_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")
_FORBIDDEN_REQUEST_HEADERS = frozenset({
    'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'expect',
})


@dataclass(frozen=True)
class PinnedHttpsResponse:
    """Bounded response returned by the pinned-IP HTTPS request contract."""

    status_code: int
    headers: tuple[tuple[str, str], ...]
    body: bytes


def send_pinned_https_request(
    *,
    gate: EgressGate,
    request: EgressRequest,
    instance_approval: InstanceDestinationApproval | None,
    workspace_slot: WorkspaceSlotConfig | None,
    source_consents: Sequence[SourceEgressConsent] | None,
    method: str = 'POST',
    headers: Mapping[str, str | bytearray] | None = None,
    body: bytes = b'',
    connect_timeout: float,
    read_timeout: float,
    max_response_bytes: int,
    socket_factory: Callable[[], Any],
    tls_context_factory: Callable[[], Any],
) -> PinnedHttpsResponse:
    """Authorize once, then send HTTPS directly to the validated numeric IP.

    Requires explicit approved egress decision through ``EgressGate`` (all three
    layers default DISABLED). Resolves and validates the URL/port/IP exactly once
    through the gate's injected resolver and SSRF rules, connects directly to the
    validated resolved IP, uses the original hostname only for TLS SNI and
    certificate hostname verification, sets the HTTP Host header explicitly to
    the validated authority, rejects all redirects, enforces connect/read
    timeouts plus a maximum response byte cap, scrubs mutable bytearray header
    buffers, and converts ordinary transport Exceptions into detached fixed-code
    ``SecurityError`` instances while preserving ``BaseException`` subclasses.

    Never opens live network connections by itself; callers supply deterministic
    socket and TLS context factories.
    """
    secret_buffers: list[bytearray] = []
    raw_socket: Any = None
    tls_socket: Any = None
    try:
        if headers is not None:
            if not isinstance(headers, Mapping):
                raise_security_error('configuration')
            for header_value in headers.values():
                if type(header_value) is bytearray:
                    secret_buffers.append(header_value)
        if (
            type(gate) is not EgressGate
            or type(request) is not EgressRequest
            or not callable(socket_factory)
            or not callable(tls_context_factory)
        ):
            raise_security_error('configuration')
        if type(method) is not str or method not in _PINNED_HTTPS_METHODS:
            raise_security_error('configuration')
        if type(body) is not bytes:
            raise_security_error('configuration')
        for timeout_value in (connect_timeout, read_timeout):
            if (
                type(timeout_value) not in (int, float)
                or not math.isfinite(timeout_value)
                or timeout_value <= 0
            ):
                raise_security_error('configuration')
        if type(max_response_bytes) is not int or max_response_bytes <= 0:
            raise_security_error('configuration')

        header_items: list[tuple[str, str]] = []
        if headers is not None:
            for header_name, header_value in headers.items():
                if type(header_name) is not str or not _HEADER_NAME_RE.fullmatch(header_name):
                    raise_security_error('configuration')
                if header_name.lower() in _FORBIDDEN_REQUEST_HEADERS:
                    raise_security_error('configuration')
                if type(header_value) is bytearray:
                    try:
                        rendered_value = bytes(header_value).decode('ascii')
                    except (UnicodeDecodeError, ValueError):
                        raise_security_error('configuration')
                elif type(header_value) is str:
                    rendered_value = header_value
                else:
                    raise_security_error('configuration')
                if any(ord(ch) < 0x20 or ord(ch) >= 0x7F for ch in rendered_value):
                    raise_security_error('configuration')
                header_items.append((header_name, rendered_value))

        decision = gate.authorize(
            request,
            instance_approval=instance_approval,
            workspace_slot=workspace_slot,
            source_consents=source_consents,
        )
        if decision.allowed is not True or decision.validated_endpoint is None:
            raise_security_error('consent')
        validated = decision.validated_endpoint
        if (
            type(validated) is not ValidatedEndpoint
            or validated.scheme != 'https'
            or not validated.resolved_ips
            or type(validated.port) is not int
            or not 1 <= validated.port <= 65535
            or not validated.path.startswith('/')
        ):
            raise_security_error('allowlist')
        pinned_ip = _parse_strict_ip(validated.resolved_ips[0]).compressed
        authority = (
            validated.host
            if validated.port == 443
            else f'{validated.host}:{validated.port}'
        )

        request_lines = [
            f'{method} {validated.path} HTTP/1.1',
            f'Host: {authority}',
            f'Content-Length: {len(body)}',
            'Connection: close',
        ]
        for header_name, header_value in header_items:
            request_lines.append(f'{header_name}: {header_value}')
        request_bytes = ('\r\n'.join(request_lines) + '\r\n\r\n').encode('ascii') + body
        for secret_buffer in secret_buffers:
            _scrub_bytearray(secret_buffer)

        try:
            tls_context = tls_context_factory()
            if tls_context is None:
                raise_security_error('configuration')
            if getattr(tls_context, 'check_hostname', None) is not True:
                raise_security_error('configuration')
            if getattr(tls_context, 'verify_mode', None) != _TLS_CERT_REQUIRED:
                raise_security_error('configuration')
            minimum_version = getattr(tls_context, 'minimum_version', None)
            try:
                minimum_version_ok = (
                    minimum_version is not None
                    and int(minimum_version) >= _TLS_VERSION_TLSV1_2
                )
            except (TypeError, ValueError):
                minimum_version_ok = False
            if not minimum_version_ok:
                raise_security_error('configuration')

            raw_socket = socket_factory()
            if raw_socket is None:
                raise_security_error('transport')
            raw_socket.settimeout(connect_timeout)
            raw_socket.connect((pinned_ip, validated.port))
            tls_socket = tls_context.wrap_socket(
                raw_socket,
                server_hostname=validated.host,
            )
            if tls_socket is None:
                raise_security_error('transport')
            tls_socket.settimeout(read_timeout)
            tls_socket.sendall(request_bytes)

            response_bytes = bytearray()
            while True:
                chunk = tls_socket.recv(4096)
                if not chunk:
                    break
                if type(chunk) not in (bytes, bytearray):
                    raise_security_error('transport')
                if len(response_bytes) + len(chunk) > max_response_bytes:
                    raise_security_error('transport')
                response_bytes.extend(chunk)

            header_end = response_bytes.find(b'\r\n\r\n')
            if header_end < 0:
                raise_security_error('transport')
            try:
                head_text = bytes(response_bytes[:header_end]).decode('iso-8859-1')
            except UnicodeDecodeError:
                raise_security_error('transport')
            head_lines = head_text.split('\r\n')
            if not head_lines:
                raise_security_error('transport')
            status_parts = head_lines[0].split(' ', 2)
            if (
                len(status_parts) < 2
                or not status_parts[0].startswith('HTTP/1.')
                or not status_parts[1].isdigit()
            ):
                raise_security_error('transport')
            status_code = int(status_parts[1])
            if not 100 <= status_code <= 599:
                raise_security_error('transport')

            response_headers: list[tuple[str, str]] = []
            redirect_headers: dict[str, str] = {}
            for header_line in head_lines[1:]:
                if not header_line or ':' not in header_line:
                    raise_security_error('transport')
                header_name, header_value = header_line.split(':', 1)
                if not header_name or any(ord(ch) < 0x20 or ord(ch) >= 0x7F for ch in header_name):
                    raise_security_error('transport')
                stripped_value = header_value.strip()
                response_headers.append((header_name, stripped_value))
                redirect_headers[header_name.lower()] = stripped_value
            reject_redirect(status_code, redirect_headers)
            response_body = bytes(response_bytes[header_end + 4:])
        except SecurityError as error:
            raise_security_error(_extract_safe_code(error, 'transport'))
        except Exception:
            raise_security_error('transport')

        return PinnedHttpsResponse(
            status_code=status_code,
            headers=tuple(response_headers),
            body=response_body,
        )
    except SecurityError as error:
        raise_security_error(_extract_safe_code(error, 'configuration'))
    except Exception:
        raise_security_error('configuration')
    finally:
        for secret_buffer in secret_buffers:
            _scrub_bytearray(secret_buffer)
        if tls_socket is not None:
            try:
                tls_socket.close()
            except Exception:
                pass
        if raw_socket is not None and raw_socket is not tls_socket:
            try:
                raw_socket.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# (d) Explicit provider dialect / capability / tokenizer / dimension check
#     + explicit optional Jev choice-index-v1 contract validation hook
# ---------------------------------------------------------------------------

class ProviderDialect(str, Enum):
    CHAT_COMPLETIONS_TEXT_V1 = 'chat-completions-text-v1'
    EMBEDDINGS_V1 = 'embeddings-v1'
    JEV_CHOICE_INDEX_V1 = JEV_CHOICE_CONTRACT


class ProviderCapability(str, Enum):
    TEXT = 'text'
    EMBEDDING = 'embedding'
    TYPED_CHOICE = 'typed_choice'


_IMPLICIT_PARITY_DIALECTS = frozenset({
    'openai', 'openai-compatible', 'openai_compatible', 'openai-compat',
    'responses', 'responses-v1', 'auto', 'default', 'any', 'iamrouter',
})

_DIALECT_ALLOWED_CAPABILITIES: Mapping[ProviderDialect, frozenset[ProviderCapability]] = {
    ProviderDialect.CHAT_COMPLETIONS_TEXT_V1: frozenset({ProviderCapability.TEXT}),
    ProviderDialect.EMBEDDINGS_V1: frozenset({ProviderCapability.EMBEDDING}),
    ProviderDialect.JEV_CHOICE_INDEX_V1: frozenset({ProviderCapability.TYPED_CHOICE}),
}

_SLOT_ALLOWED_DIALECTS: Mapping[ConnectorSlot, frozenset[ProviderDialect]] = {
    ConnectorSlot.CHAT_AGENT: frozenset({ProviderDialect.CHAT_COMPLETIONS_TEXT_V1}),
    ConnectorSlot.WIKI_EXTRACTION: frozenset({
        ProviderDialect.CHAT_COMPLETIONS_TEXT_V1,
        ProviderDialect.JEV_CHOICE_INDEX_V1,
    }),
    ConnectorSlot.OPTIONAL_EMBEDDING: frozenset({ProviderDialect.EMBEDDINGS_V1}),
}


@dataclass(frozen=True)
class ProviderCapabilityProfile:
    """Explicit provider contract rejecting implicit OpenAI-compatible parity."""

    provider_id: str
    dialect: ProviderDialect | str
    model_name: str
    tokenizer_fingerprint: str
    capabilities: frozenset[ProviderCapability]
    embedding_dimension: int | None = None
    assume_openai_parity: bool = False
    iamrouter_verified: bool = False

    def validate(self) -> ProviderDialect:
        if type(self.provider_id) is not str or not _PROVIDER_ID_RE.fullmatch(self.provider_id):
            raise_security_error('configuration')
        if type(self.assume_openai_parity) is not bool or self.assume_openai_parity is not False:
            raise_security_error('dialect')
        # IAMRouter interface remains unverified until officially supplied.
        if type(self.iamrouter_verified) is not bool or self.iamrouter_verified is not False:
            raise_security_error('dialect')

        if isinstance(self.dialect, str) and not isinstance(self.dialect, ProviderDialect):
            if self.dialect.strip().lower() in _IMPLICIT_PARITY_DIALECTS:
                raise_security_error('dialect')
            try:
                resolved_dialect = ProviderDialect(self.dialect)
            except ValueError:
                raise_security_error('dialect')
        elif isinstance(self.dialect, ProviderDialect):
            resolved_dialect = self.dialect
        else:
            raise_security_error('dialect')

        if type(self.model_name) is not str or not _MODEL_NAME_RE.fullmatch(self.model_name):
            raise_security_error('configuration')
        if type(self.tokenizer_fingerprint) is not str or not _TOKENIZER_RE.fullmatch(self.tokenizer_fingerprint):
            raise_security_error('tokenizer')

        if type(self.capabilities) is not frozenset or not self.capabilities:
            raise_security_error('capability')
        if any(not isinstance(cap, ProviderCapability) for cap in self.capabilities):
            raise_security_error('capability')

        allowed_caps = _DIALECT_ALLOWED_CAPABILITIES[resolved_dialect]
        if not self.capabilities.issubset(allowed_caps):
            raise_security_error('capability')

        if resolved_dialect is ProviderDialect.EMBEDDINGS_V1:
            if type(self.embedding_dimension) is not int or not 1 <= self.embedding_dimension <= MAX_EMBEDDING_DIMENSION:
                raise_security_error('dimension')
        else:
            if self.embedding_dimension is not None:
                raise_security_error('dimension')

        return resolved_dialect


def validate_provider_contract(
    *,
    slot: ConnectorSlot,
    profile: ProviderCapabilityProfile,
    expected_tokenizer: str,
    required_capabilities: frozenset[ProviderCapability],
    expected_dimension: int | None = None,
) -> ProviderDialect:
    """Verify explicit slot/dialect/capability/tokenizer/dimension compatibility."""
    if not isinstance(slot, ConnectorSlot) or type(profile) is not ProviderCapabilityProfile:
        raise_security_error('configuration')
    dialect = profile.validate()

    if dialect not in _SLOT_ALLOWED_DIALECTS[slot]:
        raise_security_error('dialect')

    if type(expected_tokenizer) is not str or not _TOKENIZER_RE.fullmatch(expected_tokenizer):
        raise_security_error('tokenizer')
    if profile.tokenizer_fingerprint != expected_tokenizer:
        raise_security_error('tokenizer')

    if type(required_capabilities) is not frozenset or not required_capabilities:
        raise_security_error('capability')
    if any(not isinstance(cap, ProviderCapability) for cap in required_capabilities):
        raise_security_error('capability')
    if not required_capabilities.issubset(profile.capabilities):
        raise_security_error('capability')

    if slot is ConnectorSlot.OPTIONAL_EMBEDDING:
        if type(expected_dimension) is not int or not 1 <= expected_dimension <= MAX_EMBEDDING_DIMENSION:
            raise_security_error('dimension')
        if profile.embedding_dimension != expected_dimension:
            raise_security_error('dimension')
    else:
        if expected_dimension is not None or profile.embedding_dimension is not None:
            raise_security_error('dimension')

    return dialect


def validate_embedding_vector(vector: Sequence[Any], *, expected_dimension: int) -> tuple[float, ...]:
    """Fail closed when an embedding vector has wrong dimension or non-finite values."""
    if type(expected_dimension) is not int or not 1 <= expected_dimension <= MAX_EMBEDDING_DIMENSION:
        raise_security_error('dimension')
    if isinstance(vector, (str, bytes, bytearray)) or not isinstance(vector, Sequence):
        raise_security_error('dimension')
    if len(vector) != expected_dimension:
        raise_security_error('dimension')
    values: list[float] = []
    for item in vector:
        if type(item) not in (int, float) or not math.isfinite(item):
            raise_security_error('dimension')
        values.append(float(item))
    return tuple(values)


@dataclass(frozen=True)
class JevChoiceRequest:
    """Validated optional Jev choice-index-v1 request envelope."""

    contract: str
    state: Mapping[str, Any] = field(repr=False)
    instruction: str = field(repr=False)
    options: tuple[str, ...]

    def to_payload(self) -> dict[str, Any]:
        return {
            'state': dict(self.state),
            'instruction': self.instruction,
            'options': list(self.options),
        }


@dataclass(frozen=True)
class JevChoiceResult:
    """Validated optional Jev choice-index-v1 response; no calibration claim."""

    contract: str
    index: int
    choice: str
    probabilities: tuple[float, ...] | None = None
    probabilities_calibrated: bool = False


def validate_jev_choice_request(
    *,
    state: Mapping[str, Any],
    instruction: str,
    options: Sequence[str],
    contract: str = JEV_CHOICE_CONTRACT,
) -> JevChoiceRequest:
    """Validate optional Jev choice-index-v1 request payload bounds and uniqueness."""
    if contract != JEV_CHOICE_CONTRACT:
        raise_security_error('jev_contract')
    if not isinstance(state, Mapping):
        raise_security_error('jev_contract')
    if type(instruction) is not str or not instruction.strip():
        raise_security_error('jev_contract')
    if isinstance(options, (str, bytes, bytearray)) or not isinstance(options, Sequence):
        raise_security_error('jev_contract')
    opts = tuple(options)
    if not JEV_MIN_OPTIONS <= len(opts) <= JEV_MAX_OPTIONS or len(set(opts)) != len(opts):
        raise_security_error('jev_contract')
    if any(type(opt) is not str or not opt or len(opt) > JEV_MAX_OPTION_LEN for opt in opts):
        raise_security_error('jev_contract')
    try:
        encoded = json.dumps(
            {'state': dict(state), 'instruction': instruction, 'options': list(opts)},
            ensure_ascii=False,
        ).encode('utf-8')
    except (TypeError, ValueError, UnicodeError):
        raise_security_error('jev_contract')
    if len(encoded) > JEV_MAX_PAYLOAD_BYTES:
        raise_security_error('jev_contract')
    return JevChoiceRequest(
        contract=JEV_CHOICE_CONTRACT,
        state=dict(state),
        instruction=instruction,
        options=opts,
    )


def validate_jev_choice_response(
    response: Mapping[str, Any],
    options: Sequence[str],
    *,
    contract: str = JEV_CHOICE_CONTRACT,
) -> JevChoiceResult:
    """Validate optional Jev choice-index-v1 typed response (never chat-text parsing)."""
    if contract != JEV_CHOICE_CONTRACT:
        raise_security_error('jev_contract')
    if not isinstance(response, Mapping):
        raise_security_error('jev_contract')
    # Reject chat-completions envelopes passed into the typed choice hook.
    if 'choices' in response or 'messages' in response:
        raise_security_error('jev_contract')
    if isinstance(options, (str, bytes, bytearray)) or not isinstance(options, Sequence):
        raise_security_error('jev_contract')
    opts = tuple(options)
    if not JEV_MIN_OPTIONS <= len(opts) <= JEV_MAX_OPTIONS or len(set(opts)) != len(opts):
        raise_security_error('jev_contract')

    idx = response.get('index')
    if type(idx) is not int or not 0 <= idx < len(opts):
        raise_security_error('jev_contract')
    choice = response.get('choice')
    if type(choice) is not str or choice != opts[idx]:
        raise_security_error('jev_contract')

    raw_probs = response.get('probabilities')
    parsed_probs: tuple[float, ...] | None = None
    if raw_probs is not None:
        if isinstance(raw_probs, (str, bytes, bytearray)) or not isinstance(raw_probs, Sequence):
            raise_security_error('jev_contract')
        if len(raw_probs) != len(opts):
            raise_security_error('jev_contract')
        probs: list[float] = []
        for p in raw_probs:
            if type(p) not in (int, float) or not math.isfinite(p) or not 0.0 <= p <= 1.0:
                raise_security_error('jev_contract')
            probs.append(float(p))
        parsed_probs = tuple(probs)

    return JevChoiceResult(
        contract=JEV_CHOICE_CONTRACT,
        index=idx,
        choice=choice,
        probabilities=parsed_probs,
        probabilities_calibrated=False,
    )
