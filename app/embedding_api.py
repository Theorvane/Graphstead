"""Owner-scoped embedding model API configuration and encrypted key custody.

Configuration only: no provider, IAMRouter or /v1/embeddings HTTP call is made
here. Secrets are stored only as local_custody Fernet envelopes; plaintext and
ciphertext never appear in API responses, errors or logs.
"""
from __future__ import annotations

import re
from datetime import timezone
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException

from . import index_generations
from .infra.storage import db
from .llm.embedding_config import (
    EXTERNAL_BACKEND,
    LIVE_EMBEDDING_HTTP_ENABLED,
    MINILM_BACKEND,
    MINILM_DIMENSION,
    MINILM_MODEL,
    MINILM_PROVIDER,
    EmbeddingConfig,
    check_generation_compatibility,
)
from .llm.local_custody import (
    EncryptedSecret,
    LocalCustodyError,
    current_key,
    decrypt_secret,
    encrypt_secret,
    scrub_bytearray,
)
from .llm.security import MAX_EMBEDDING_DIMENSION, SecurityError
from .workspace_api import mutation

_PROVIDER_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{1,63}$')
_MODEL_RE = re.compile(r'^[A-Za-z0-9_./:-]{1,128}$')
_UPDATE_FIELDS = frozenset({
    'backend',
    'external_enabled',
    'provider',
    'base_url',
    'model',
    'dimension',
    'api_key',
    'clear_api_key',
    'allow_loopback',
})
_SELECT_FIELDS = (
    'backend,external_enabled,provider,base_url,model,dimension,'
    'api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,'
    'allow_loopback,updated_at'
)


def _security_detail(code: str | None) -> str:
    return {
        'allowlist': 'embedding_base_url_invalid',
        'ssrf': 'embedding_endpoint_blocked',
        'dimension': 'embedding_dimension_invalid',
        'custody': 'embedding_api_key_invalid',
    }.get(code, 'embedding_configuration_invalid')


def _utc_iso(value) -> str:
    if hasattr(value, 'astimezone'):
        return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    if isinstance(value, str) and value:
        return value
    return '1970-01-01T00:00:00Z'


def _envelope_from_row(row) -> EncryptedSecret | None:
    if row is None or not row['api_key_present']:
        return None
    if (not row['api_key_ciphertext'] or not row['api_key_key_id']
            or row['api_key_version'] is None):
        raise LocalCustodyError('llm_credential_unreadable')
    return EncryptedSecret(
        key_id=row['api_key_key_id'],
        version=int(row['api_key_version']),
        ciphertext=row['api_key_ciphertext'],
        updated_at=_utc_iso(row['updated_at']),
    )


def _config_from_row(row) -> EmbeddingConfig:
    if row is None or row['backend'] == MINILM_BACKEND:
        return EmbeddingConfig()
    return EmbeddingConfig(
        backend=row['backend'],
        provider=row['provider'],
        base_url=row['base_url'],
        model=row['model'],
        encrypted_api_key=_envelope_from_row(row),
        dimension=row['dimension'],
        external_enabled=bool(row['external_enabled']),
        allow_loopback=bool(row['allow_loopback']),
    )


def _safe_base_url(raw) -> tuple[str, str]:
    if type(raw) is not str or not raw:
        return '', ''
    try:
        parts = urlsplit(raw)
        host = parts.hostname
        port = parts.port
    except ValueError:
        return '', ''
    if (parts.scheme != 'https' or not host or parts.username is not None
            or parts.password is not None or '@' in parts.netloc
            or parts.query or parts.fragment or parts.path not in ('', '/v1')):
        return '', ''
    netloc = f'[{host}]' if ':' in host else host
    if port is not None:
        netloc = f'{netloc}:{port}'
    return f'https://{netloc}{parts.path}', netloc


def _public_settings(config: EmbeddingConfig, active_fingerprint: str | None) -> dict:
    compatibility = check_generation_compatibility(config, active_fingerprint)
    base_url, base_url_host = _safe_base_url(config.base_url)
    return {
        'backend': config.backend,
        'external_enabled': config.external_enabled,
        'provider': config.provider,
        'base_url': base_url,
        'base_url_present': bool(config.base_url),
        'base_url_host': base_url_host,
        'model': config.model,
        'dimension': config.dimension,
        'api_key_present': config.encrypted_api_key is not None,
        'api_key_version': (
            config.encrypted_api_key.version if config.encrypted_api_key is not None else None
        ),
        'allow_loopback': config.allow_loopback,
        'active_generation_compatible': compatibility.compatible,
        'requires_generation_cutover': compatibility.requires_new_generation,
        'compatibility_reason': compatibility.reason,
        'live_http_enabled': LIVE_EMBEDDING_HTTP_ENABLED,
    }


def _current_response(c, scope) -> dict:
    wid = scope.principal.workspace_id
    row = c.execute(
        f'SELECT {_SELECT_FIELDS} FROM embedding_settings WHERE workspace_id=%s',
        (wid,),
    ).fetchone()
    config = _config_from_row(row)
    try:
        config.validate()
    except SecurityError:
        raise HTTPException(503, 'embedding_settings_unreadable') from None
    active = index_generations.active(c, wid)
    fingerprint = active['model_version'] if active else None
    return _public_settings(config, fingerprint)


def _validate_update(body, existing) -> tuple[EmbeddingConfig, EncryptedSecret | None]:
    if not isinstance(body, dict) or set(body) - _UPDATE_FIELDS:
        raise HTTPException(400, 'embedding_configuration_invalid')
    backend = body.get('backend')
    if backend == MINILM_BACKEND:
        if body.get('external_enabled', False) is not False:
            raise HTTPException(400, 'embedding_configuration_invalid')
        if body.get('allow_loopback', False) is not False:
            raise HTTPException(400, 'embedding_configuration_invalid')
        if 'provider' in body and body['provider'] != MINILM_PROVIDER:
            raise HTTPException(400, 'embedding_configuration_invalid')
        if 'base_url' in body and body['base_url'] != '':
            raise HTTPException(400, 'embedding_configuration_invalid')
        if 'model' in body and body['model'] != MINILM_MODEL:
            raise HTTPException(400, 'embedding_model_invalid')
        if 'dimension' in body and (
                type(body['dimension']) is not int or body['dimension'] != MINILM_DIMENSION):
            raise HTTPException(400, 'embedding_dimension_invalid')
        if body.get('api_key') not in (None, ''):
            raise HTTPException(400, 'embedding_configuration_invalid')
        if 'clear_api_key' in body and type(body['clear_api_key']) is not bool:
            raise HTTPException(400, 'embedding_configuration_invalid')
        return EmbeddingConfig(), None
    if backend != EXTERNAL_BACKEND:
        raise HTTPException(400, 'embedding_configuration_invalid')
    if body.get('external_enabled') is not True:
        raise HTTPException(400, 'embedding_external_disabled')
    allow_loopback = body.get('allow_loopback', False)
    if type(allow_loopback) is not bool:
        raise HTTPException(400, 'embedding_configuration_invalid')
    provider = body.get('provider')
    if (type(provider) is not str or provider == MINILM_PROVIDER
            or not _PROVIDER_RE.fullmatch(provider)):
        raise HTTPException(400, 'embedding_provider_invalid')
    model = body.get('model')
    if type(model) is not str or not _MODEL_RE.fullmatch(model):
        raise HTTPException(400, 'embedding_model_invalid')
    base_url = body.get('base_url')
    if type(base_url) is not str or not base_url:
        raise HTTPException(400, 'embedding_base_url_invalid')
    dimension = body.get('dimension')
    if (type(dimension) is not int or not 1 <= dimension <= MAX_EMBEDDING_DIMENSION):
        raise HTTPException(400, 'embedding_dimension_invalid')
    clear_api_key = body.get('clear_api_key', False)
    if type(clear_api_key) is not bool:
        raise HTTPException(400, 'embedding_configuration_invalid')
    api_key = body.get('api_key')
    if api_key is not None:
        if (type(api_key) is not str or not 1 <= len(api_key) <= 512
                or not api_key.isascii() or not api_key.isprintable()
                or not api_key.strip()):
            raise HTTPException(400, 'embedding_api_key_invalid')
    if clear_api_key and api_key is not None:
        raise HTTPException(400, 'embedding_configuration_invalid')

    existing_envelope = _envelope_from_row(existing)
    try:
        current_key()
    except LocalCustodyError as exc:
        raise HTTPException(exc.status_code, exc.code) from None
    if api_key is not None:
        version = existing_envelope.version + 1 if existing_envelope is not None else 1
        try:
            envelope = encrypt_secret(
                bytearray(api_key.encode('utf-8')),
                version=version,
            )
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None
    elif clear_api_key or existing_envelope is None:
        raise HTTPException(400, 'embedding_api_key_required')
    else:
        try:
            plaintext = decrypt_secret(existing_envelope)
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None
        try:
            envelope = existing_envelope
        finally:
            scrub_bytearray(plaintext)

    config = EmbeddingConfig(
        backend=EXTERNAL_BACKEND,
        provider=provider,
        base_url=base_url,
        model=model,
        encrypted_api_key=envelope,
        dimension=dimension,
        external_enabled=True,
        allow_loopback=allow_loopback,
    )
    try:
        config.validate()
    except SecurityError as exc:
        raise HTTPException(400, _security_detail(exc.code)) from None
    return config, envelope


def register_embedding_api(app, current, write_guard):
    @app.get('/api/settings/embedding')
    def get_embedding_settings(row=Depends(current)):
        scope = row['scope']
        try:
            with db() as c:
                scope.authenticate(c)
                scope.admin(c)
                return _current_response(c, scope)
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None

    @app.put('/api/settings/embedding')
    def update_embedding_settings(body: dict, row=Depends(write_guard)):
        scope = row['scope']
        try:
            with mutation(scope) as c:
                wid = scope.principal.workspace_id
                existing = c.execute(
                    f'SELECT {_SELECT_FIELDS} FROM embedding_settings '
                    'WHERE workspace_id=%s FOR UPDATE',
                    (wid,),
                ).fetchone()
                config, envelope = _validate_update(body, existing)
                if config.backend == MINILM_BACKEND:
                    values = (
                        wid, MINILM_BACKEND, False, MINILM_PROVIDER, '',
                        MINILM_MODEL, MINILM_DIMENSION, '', None, '', False, False,
                        scope.principal.user_id,
                    )
                else:
                    values = (
                        wid, EXTERNAL_BACKEND, True, config.provider, config.base_url,
                        config.model, config.dimension, envelope.ciphertext,
                        envelope.version, envelope.key_id, True,
                        config.allow_loopback, scope.principal.user_id,
                    )
                c.execute(
                    '''INSERT INTO embedding_settings(
                         workspace_id,backend,external_enabled,provider,base_url,
                         model,dimension,api_key_ciphertext,api_key_version,
                         api_key_key_id,api_key_present,allow_loopback,updated_at,
                         updated_by
                       ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,now(),%s)
                       ON CONFLICT(workspace_id) DO UPDATE SET
                         backend=excluded.backend,
                         external_enabled=excluded.external_enabled,
                         provider=excluded.provider,
                         base_url=excluded.base_url,
                         model=excluded.model,
                         dimension=excluded.dimension,
                         api_key_ciphertext=excluded.api_key_ciphertext,
                         api_key_version=excluded.api_key_version,
                         api_key_key_id=excluded.api_key_key_id,
                         api_key_present=excluded.api_key_present,
                         allow_loopback=excluded.allow_loopback,
                         updated_at=now(),
                         updated_by=excluded.updated_by''',
                    values,
                )
                return _current_response(c, scope)
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None
