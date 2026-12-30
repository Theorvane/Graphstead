"""Embedding backend configuration: local MiniLM default + default-OFF external API.

Pure typed configuration and validation only. No network, DNS, model loading,
downloading, database or HTTP call is performed here. External IAMRouter /
OpenAI-compatible embeddings remain default-DISABLED until an explicit owner
decision enables a separately verified transport path.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from .local_custody import EncryptedSecret, LocalCustodyError
from .security import (
    MAX_EMBEDDING_DIMENSION,
    EndpointRule,
    SecurityError,
    raise_security_error,
)

MINILM_BACKEND = 'minilm'
EXTERNAL_BACKEND = 'external_api'
MINILM_PROVIDER = 'minilm'
MINILM_MODEL = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
MINILM_DIMENSION = 384
MAX_URL_LENGTH = 2048
MAX_EMBEDDING_INPUTS = 2048
MAX_EMBEDDING_INPUT_BYTES = 4 * 1024 * 1024
ENDPOINT_PATH = '/v1/embeddings'
LIVE_EMBEDDING_HTTP_ENABLED = False  # Retained for pure-contract compatibility; runtime lives in embedding_provider.
EXTERNAL_FINGERPRINT_PREFIX = 'external_api:v1:sha256:'

_PROVIDER_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{1,63}$')
_MODEL_RE = re.compile(r'^[A-Za-z0-9_./:-]{1,128}$')
_VALIDATION_APPROVAL_ID = '00000000-0000-4000-8000-000000000000'


def _credential_metadata(envelope: EncryptedSecret | None) -> dict[str, Any] | None:
    if envelope is None:
        return None
    if type(envelope) is not EncryptedSecret:
        raise_security_error('custody')
    try:
        envelope.validate()
        return envelope.metadata().to_public_dict()
    except LocalCustodyError:
        raise_security_error('custody')


def _parse_base_url(
    base_url: Any,
    *,
    allow_loopback: bool,
    approval_id: str,
) -> tuple[str, EndpointRule | None]:
    try:
        if type(base_url) is not str or not base_url or len(base_url) > MAX_URL_LENGTH:
            raise_security_error('allowlist')
        if (not base_url.isascii()
                or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in base_url)
                or '\\' in base_url or '?' in base_url or '#' in base_url or '@' in base_url):
            raise_security_error('allowlist')
        parts = urlsplit(base_url)
        if (parts.username is not None or parts.password is not None
                or '@' in parts.netloc or parts.query or parts.fragment
                or parts.scheme != 'https'):
            raise_security_error('allowlist')
        if parts.path not in ('', '/v1'):
            raise_security_error('allowlist')
        netloc = parts.netloc
        if not netloc:
            raise_security_error('allowlist')
    except SecurityError:
        raise
    except (ValueError, TypeError, UnicodeError):
        raise_security_error('allowlist')

    rule: EndpointRule | None = None
    if '[' in netloc or ']' in netloc:
        if not allow_loopback or not netloc.startswith('['):
            raise_security_error('ssrf')
        end = netloc.find(']')
        if end < 0:
            raise_security_error('allowlist')
        host_text = netloc[1:end]
        rest = netloc[end + 1:]
        try:
            address = ipaddress.ip_address(host_text)
        except ValueError:
            raise_security_error('ssrf')
        if (type(address) is not ipaddress.IPv6Address or not address.is_loopback
                or address.ipv4_mapped is not None or address.sixtofour is not None
                or address.teredo is not None or host_text != address.compressed):
            raise_security_error('ssrf')
        if rest == '':
            port = 443
            expected_netloc = f'[{address.compressed}]'
        elif rest.startswith(':'):
            port_text = rest[1:]
            if not port_text.isdigit() or (len(port_text) > 1 and port_text.startswith('0')):
                raise_security_error('allowlist')
            port = int(port_text)
            if not 1 <= port <= 65535:
                raise_security_error('allowlist')
            expected_netloc = f'[{address.compressed}]:{port_text}'
        else:
            raise_security_error('allowlist')
        if netloc != expected_netloc:
            raise_security_error('allowlist')
        host = address.compressed
        canonical_netloc = expected_netloc
    else:
        if ':' in netloc:
            host_text, port_text = netloc.rsplit(':', 1)
            if not port_text.isdigit() or (len(port_text) > 1 and port_text.startswith('0')):
                raise_security_error('allowlist')
            port = int(port_text)
            if not 1 <= port <= 65535:
                raise_security_error('allowlist')
            expected_netloc = f'{host_text}:{port_text}'
        else:
            host_text = netloc
            port = 443
            expected_netloc = host_text
        if not host_text or host_text != host_text.lower() or netloc != expected_netloc:
            raise_security_error('allowlist')
        host = host_text
        canonical_netloc = expected_netloc
        if host == 'localhost' or host.endswith('.localhost'):
            if not allow_loopback or host != 'localhost':
                raise_security_error('ssrf')
            try:
                UUID(approval_id)
            except (ValueError, TypeError, AttributeError):
                raise_security_error('configuration')
        else:
            try:
                address = ipaddress.ip_address(host)
            except ValueError:
                address = None
            if address is not None:
                if not allow_loopback or not address.is_loopback:
                    raise_security_error('ssrf')
                try:
                    UUID(approval_id)
                except (ValueError, TypeError, AttributeError):
                    raise_security_error('configuration')
            else:
                rule = EndpointRule(
                    approval_id=approval_id,
                    host=host,
                    port=port,
                    scheme='https',
                    allowed_paths=frozenset({ENDPOINT_PATH}),
                    approved_private_ips=frozenset(),
                    require_tls=True,
                )
                rule.validate()
    endpoint_url = f'https://{canonical_netloc}{ENDPOINT_PATH}'
    return endpoint_url, rule


def _is_valid_approval_id(value: Any) -> bool:
    if type(value) is not str:
        return False
    try:
        return str(UUID(value)) == value.lower()
    except (ValueError, TypeError, AttributeError):
        return False


@dataclass(frozen=True)
class EmbeddingConfig:
    """Plain typed embedding configuration; local MiniLM is the strict default."""

    backend: str = MINILM_BACKEND
    provider: str = MINILM_PROVIDER
    base_url: str = ''
    model: str | None = None
    encrypted_api_key: EncryptedSecret | None = field(default=None, repr=False)
    dimension: int | None = None
    external_enabled: bool = False
    allow_loopback: bool = False
    approval_id: str | None = None
    tokenizer_sha256: str | None = None
    dialect: str | None = None

    def __post_init__(self) -> None:
        if self.backend == MINILM_BACKEND:
            if self.model is None:
                object.__setattr__(self, 'model', MINILM_MODEL)
            if self.dimension is None:
                object.__setattr__(self, 'dimension', MINILM_DIMENSION)

    def validate(self) -> None:
        if self.backend == MINILM_BACKEND:
            if (type(self.provider) is not str or self.provider != MINILM_PROVIDER
                    or type(self.model) is not str or self.model != MINILM_MODEL):
                raise_security_error('configuration')
            if type(self.dimension) is not int or self.dimension != MINILM_DIMENSION:
                raise_security_error('dimension')
            if (type(self.external_enabled) is not bool or self.external_enabled is not False
                    or type(self.base_url) is not str or self.base_url != ''
                    or self.encrypted_api_key is not None
                    or type(self.allow_loopback) is not bool or self.allow_loopback is not False
                    or self.approval_id is not None or self.tokenizer_sha256 is not None
                    or self.dialect is not None):
                raise_security_error('configuration')
            return
        if self.backend != EXTERNAL_BACKEND:
            raise_security_error('configuration')
        if type(self.external_enabled) is not bool or self.external_enabled is not True:
            raise_security_error('configuration')
        if type(self.allow_loopback) is not bool:
            raise_security_error('configuration')
        if (type(self.provider) is not str or not _PROVIDER_RE.fullmatch(self.provider)
                or self.provider == MINILM_PROVIDER):
            raise_security_error('configuration')
        if type(self.model) is not str or not _MODEL_RE.fullmatch(self.model):
            raise_security_error('configuration')
        if (type(self.dimension) is not int
                or not 1 <= self.dimension <= MAX_EMBEDDING_DIMENSION):
            raise_security_error('dimension')
        if self.approval_id is not None and not _is_valid_approval_id(self.approval_id):
            raise_security_error('configuration')
        if self.tokenizer_sha256 is not None and (
                type(self.tokenizer_sha256) is not str
                or not re.fullmatch(r'[0-9a-f]{64}', self.tokenizer_sha256)):
            raise_security_error('tokenizer')
        if self.dialect is not None and self.dialect != 'embeddings-v1':
            raise_security_error('dialect')
        if type(self.encrypted_api_key) is not EncryptedSecret:
            raise_security_error('custody')
        _credential_metadata(self.encrypted_api_key)
        if type(self.base_url) is not str or not self.base_url:
            raise_security_error('allowlist')
        _parse_base_url(
            self.base_url,
            allow_loopback=self.allow_loopback,
            approval_id=_VALIDATION_APPROVAL_ID,
        )

    def to_public_dict(self) -> dict[str, Any]:
        """Serializable API/Settings summary; metadata only, zero plaintext/ciphertext."""
        self.validate()
        return {
            'backend': self.backend,
            'provider': self.provider,
            'base_url': self.base_url,
            'model': self.model,
            'dimension': self.dimension,
            'external_enabled': self.external_enabled,
            'allow_loopback': self.allow_loopback,
            'encrypted_api_key': _credential_metadata(self.encrypted_api_key),
        }

    def __repr__(self) -> str:
        return (
            f'EmbeddingConfig(backend={self.backend!r}, provider={self.provider!r}, '
            f'base_url_present={bool(self.base_url)!r}, model={self.model!r}, '
            f'dimension={self.dimension!r}, external_enabled={self.external_enabled!r}, '
            f'allow_loopback={self.allow_loopback!r}, '
            f'credential_present={self.encrypted_api_key is not None!r})'
        )


def canonical_external_endpoint(config: EmbeddingConfig) -> str:
    """Exact canonical HTTPS /v1/embeddings destination without any I/O."""
    if type(config) is not EmbeddingConfig:
        raise_security_error('configuration')
    config.validate()
    if config.backend != EXTERNAL_BACKEND:
        raise_security_error('configuration')
    endpoint, _rule = _parse_base_url(
        config.base_url,
        allow_loopback=config.allow_loopback,
        approval_id=config.approval_id or _VALIDATION_APPROVAL_ID,
    )
    return endpoint


def embedding_generation_fingerprint(config: EmbeddingConfig) -> str:
    """Canonical configured generation identity; never includes keys."""
    if type(config) is not EmbeddingConfig:
        raise_security_error('configuration')
    config.validate()
    if config.backend == EXTERNAL_BACKEND and (
            config.approval_id is not None or config.tokenizer_sha256 is not None
            or config.dialect is not None):
        endpoint = canonical_external_endpoint(config)
        canonical = json.dumps({
            'backend': config.backend,
            'provider': config.provider,
            'endpoint': endpoint,
            'model': config.model,
            'tokenizer_sha256': config.tokenizer_sha256,
            'dialect': config.dialect,
            'dimension': config.dimension,
        }, sort_keys=True, separators=(',', ':'), ensure_ascii=True)
        return EXTERNAL_FINGERPRINT_PREFIX + hashlib.sha256(canonical.encode('ascii')).hexdigest()
    return f'backend={config.backend};model={config.model};dimension={config.dimension}'


@dataclass(frozen=True)
class GenerationCompatibility:
    """Result of comparing an embedding config with the active index generation."""

    compatible: bool
    requires_new_generation: bool
    reason: str
    configured_fingerprint: str
    active_fingerprint: str | None


def check_generation_compatibility(
    config: EmbeddingConfig,
    active_fingerprint: str | None,
) -> GenerationCompatibility:
    """Reject silent mixing by requiring an atomic candidate generation switch.

    A matching local MiniLM fingerprint (the existing PR #73 embedding_runtime
    fingerprint shape) or a matching configured descriptor is compatible.
    A different model, backend or dimension returns compatible=False with
    requires_new_generation=True so callers must use the staged candidate
    generation cutover rather than mixing vectors.
    """
    configured = embedding_generation_fingerprint(config)
    if active_fingerprint is None or active_fingerprint in ('', 'none', 'uninitialized'):
        return GenerationCompatibility(
            compatible=True,
            requires_new_generation=False,
            reason='no_active_generation',
            configured_fingerprint=configured,
            active_fingerprint=None if active_fingerprint is None else active_fingerprint,
        )
    if type(active_fingerprint) is not str:
        raise_security_error('configuration')
    matched = active_fingerprint == configured
    if not matched and config.backend == MINILM_BACKEND:
        matched = (
            active_fingerprint.startswith(MINILM_MODEL + ':')
            and (
                f':dim{MINILM_DIMENSION}:' in active_fingerprint
                or active_fingerprint.endswith(f':dim{MINILM_DIMENSION}')
            )
        )
    if matched:
        return GenerationCompatibility(
            compatible=True,
            requires_new_generation=False,
            reason='compatible',
            configured_fingerprint=configured,
            active_fingerprint=active_fingerprint,
        )
    return GenerationCompatibility(
        compatible=False,
        requires_new_generation=True,
        reason='generation_switch_required',
        configured_fingerprint=configured,
        active_fingerprint=active_fingerprint,
    )


@dataclass(frozen=True)
class EmbeddingEndpointRequest:
    """Pure IAMRouter-ready request data; never performs a live HTTP call."""

    endpoint_url: str
    method: str
    payload: dict[str, Any] = field(repr=False)
    approval_id: str
    endpoint_rule: EndpointRule | None
    allow_loopback_owner_local: bool
    expected_dimension: int
    credential_metadata: dict[str, Any]
    requires_pinned_https: bool = True
    live_http_enabled: bool = False

    def __repr__(self) -> str:
        return (
            f'EmbeddingEndpointRequest(endpoint_url={self.endpoint_url!r}, '
            f'method={self.method!r}, approval_id={self.approval_id!r}, '
            f'allow_loopback_owner_local={self.allow_loopback_owner_local!r}, '
            f'expected_dimension={self.expected_dimension!r}, '
            f'requires_pinned_https={self.requires_pinned_https!r}, '
            f'live_http_enabled={self.live_http_enabled!r})'
        )


def build_embedding_request(
    config: EmbeddingConfig,
    *,
    texts: Any,
    approval_id: str,
) -> EmbeddingEndpointRequest:
    """Build pure request data for a future pinned-IP HTTPS IAMRouter call.

    Does not decrypt the API key, send HTTP, resolve DNS or contact a provider.
    The encrypted API key metadata is passed as a reference; a future verified
    transport opens it via ``local_custody`` only at the PR #76 egress boundary.
    """
    if type(config) is not EmbeddingConfig:
        raise_security_error('configuration')
    config.validate()
    if config.backend != EXTERNAL_BACKEND:
        raise_security_error('configuration')
    if isinstance(texts, (str, bytes, bytearray)) or not isinstance(texts, (list, tuple)):
        raise_security_error('configuration')
    items = tuple(texts)
    if (not 1 <= len(items) <= MAX_EMBEDDING_INPUTS
            or any(type(item) is not str for item in items)):
        raise_security_error('configuration')
    try:
        total_bytes = sum(len(item.encode('utf-8')) for item in items)
    except UnicodeError:
        raise_security_error('configuration')
    if total_bytes > MAX_EMBEDDING_INPUT_BYTES:
        raise_security_error('configuration')
    if not _is_valid_approval_id(approval_id):
        raise_security_error('configuration')
    endpoint_url, rule = _parse_base_url(
        config.base_url,
        allow_loopback=config.allow_loopback,
        approval_id=approval_id,
    )
    credential_metadata = _credential_metadata(config.encrypted_api_key)
    if credential_metadata is None:
        raise_security_error('custody')
    return EmbeddingEndpointRequest(
        endpoint_url=endpoint_url,
        method='POST',
        payload={'model': config.model, 'input': list(items)},
        approval_id=approval_id,
        endpoint_rule=rule,
        allow_loopback_owner_local=config.allow_loopback,
        expected_dimension=config.dimension,
        credential_metadata=credential_metadata,
        requires_pinned_https=True,
        live_http_enabled=LIVE_EMBEDDING_HTTP_ENABLED,
    )
