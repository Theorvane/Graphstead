"""Owner-scoped embedding model API configuration and encrypted key custody.

Configuration only: no provider, IAMRouter or /v1/embeddings HTTP call is made
here. Secrets are stored only as local_custody Fernet envelopes; plaintext and
ciphertext never appear in API responses, errors or logs.

Custody boundary: provider dispatch (app/infra/embedding_provider.py) decrypts
the envelope only when an external request is authorized and scrubs the mutable
key/Authorization buffers through worker exit. This settings endpoint never
performs inference; a retained-key PUT still verifies that the existing
ciphertext remains readable under the current/previous master key (the inherited
PR #85 rotation contract), produces no plaintext output, scrubs the temporary
buffer immediately, and fails closed 503 without mutation for unreadable or
tampered envelopes.
"""
from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import Depends, HTTPException

from . import index_generations
from .domain.knowledge import digest
from .infra import embedding_provider as provider
from .infra.embedding_provider import config_from_settings_row, envelope_from_settings_row
from .infra.storage import db
from .llm.embedding_config import (
    EXTERNAL_BACKEND,
    MINILM_BACKEND,
    MINILM_DIMENSION,
    MINILM_MODEL,
    MINILM_PROVIDER,
    EmbeddingConfig,
    canonical_external_endpoint,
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
from .llm.security import SecurityError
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
    'approval_id',
})
_CONSENT_FIELDS = frozenset({
    'revision',
    'content_sha256',
    'explicit_confirmation',
    'expires_at',
})
_SELECT_FIELDS = (
    'backend,external_enabled,provider,base_url,model,dimension,'
    'api_key_ciphertext,api_key_version,api_key_key_id,api_key_present,'
    'allow_loopback,approval_id,config_version,updated_at'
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


def _public_settings(config: EmbeddingConfig, active_fingerprint: str | None,
                     approval_id: str | None = None, config_version: int = 1) -> dict:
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
        'approval_id': approval_id,
        'config_version': config_version,
        'active_generation_compatible': compatibility.compatible,
        'requires_generation_cutover': compatibility.requires_new_generation,
        'compatibility_reason': compatibility.reason,
        'live_http_enabled': provider.external_http_enabled(),
    }


def _settings_state(c, wid):
    row = c.execute(
        f'SELECT {_SELECT_FIELDS} FROM embedding_settings WHERE workspace_id=%s',
        (wid,),
    ).fetchone()
    approval = None
    if row is not None and row['backend'] == EXTERNAL_BACKEND and row['approval_id'] is not None:
        approval = c.execute(
            'SELECT * FROM embedding_approvals WHERE id=%s', (str(row['approval_id']),),
        ).fetchone()
    try:
        config = config_from_settings_row(row, approval)
        config.validate()
    except SecurityError:
        raise HTTPException(503, 'embedding_settings_unreadable') from None
    return row, config


def _current_response(c, scope) -> dict:
    wid = scope.principal.workspace_id
    row, config = _settings_state(c, wid)
    active = index_generations.active(c, wid)
    fingerprint = active['model_version'] if active else None
    return _public_settings(
        config, fingerprint,
        approval_id=str(row['approval_id']) if row is not None and row['approval_id'] else None,
        config_version=int(row['config_version']) if row is not None else 1,
    )


def _validate_update(c, body, existing) -> tuple[EmbeddingConfig, EncryptedSecret | None, str | None]:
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
        if 'approval_id' in body and body['approval_id'] is not None:
            raise HTTPException(400, 'embedding_configuration_invalid')
        return EmbeddingConfig(), None, None
    if backend != EXTERNAL_BACKEND:
        raise HTTPException(400, 'embedding_configuration_invalid')
    if body.get('external_enabled') is not True:
        raise HTTPException(400, 'embedding_external_disabled')
    allow_loopback = body.get('allow_loopback', False)
    if type(allow_loopback) is not bool:
        raise HTTPException(400, 'embedding_configuration_invalid')
    if allow_loopback is not False:
        raise HTTPException(400, 'embedding_endpoint_blocked')
    provider_name = body.get('provider')
    if (type(provider_name) is not str or provider_name == MINILM_PROVIDER
            or not _PROVIDER_RE.fullmatch(provider_name)):
        raise HTTPException(400, 'embedding_provider_invalid')
    model = body.get('model')
    if type(model) is not str or not _MODEL_RE.fullmatch(model):
        raise HTTPException(400, 'embedding_model_invalid')
    base_url = body.get('base_url')
    if type(base_url) is not str or not base_url:
        raise HTTPException(400, 'embedding_base_url_invalid')
    dimension = body.get('dimension')
    if type(dimension) is not int or dimension != 384:
        raise HTTPException(400, 'embedding_dimension_invalid')
    requested_approval = body.get('approval_id')
    if requested_approval is not None:
        try:
            if type(requested_approval) is not str or str(UUID(requested_approval)) != requested_approval:
                raise ValueError
        except (ValueError, TypeError, AttributeError):
            raise HTTPException(400, 'embedding_approval_required') from None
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

    existing_envelope = envelope_from_settings_row(existing)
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
        # Inherited PR #85 saved-key readability check: retained-key PUT must
        # reject unreadable/tampered ciphertext with 503 before any settings
        # mutation under the current or previous master key. This is the only
        # settings-API decryption; it never returns or logs plaintext and the
        # buffer is scrubbed immediately. External inference decryption happens
        # only at dispatch in embedding_provider.py.
        try:
            plaintext = decrypt_secret(existing_envelope)
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None
        try:
            envelope = existing_envelope
        finally:
            scrub_bytearray(plaintext)

    draft = EmbeddingConfig(
        backend=EXTERNAL_BACKEND,
        provider=provider_name,
        base_url=base_url,
        model=model,
        encrypted_api_key=envelope,
        dimension=dimension,
        external_enabled=True,
        allow_loopback=allow_loopback,
    )
    try:
        draft.validate()
        endpoint_url = canonical_external_endpoint(draft)
    except SecurityError as exc:
        raise HTTPException(400, _security_detail(exc.code)) from None
    approval = provider.approval_for_binding(
        c,
        destination_url=endpoint_url,
        provider=provider_name,
        model=model,
        approval_id=requested_approval,
    )
    if approval is None:
        raise HTTPException(400, 'embedding_approval_required')
    approval_id = str(approval['id'])
    config = EmbeddingConfig(
        backend=EXTERNAL_BACKEND,
        provider=provider_name,
        base_url=base_url,
        model=model,
        encrypted_api_key=envelope,
        dimension=dimension,
        external_enabled=True,
        allow_loopback=False,
        approval_id=approval_id,
        tokenizer_sha256=str(approval['tokenizer_sha256']),
        dialect='embeddings-v1',
    )
    try:
        config.validate()
    except SecurityError as exc:
        raise HTTPException(400, _security_detail(exc.code)) from None
    return config, envelope, approval_id


def _material_tuple(config: EmbeddingConfig, approval_id: str | None):
    return (
        config.backend, config.external_enabled, config.provider, config.base_url,
        config.model, config.dimension, bool(config.allow_loopback), approval_id,
    )


def _consent_response(c, scope, note, row) -> dict:
    wid = str(scope.principal.workspace_id)
    now = time.time()
    state = provider.load_workspace_state(c, wid)
    active = False
    if row is not None:
        active = (
            row['explicit_confirmation'] == 'ALLOW_SOURCE_EGRESS'
            and row['grantor_authorized']
            and row['revoked_at'] is None
            and provider.timestamp_epoch(row['expires_at']) > now
            and state.external is True
            and state.approval_id == str(row['approval_id'])
            and state.config.model == row['model']
            and state.policy_version == int(row['policy_version'])
            and state.config_version == int(row['config_version'])
            and int(row['revision']) == int(note['rev'])
            and row['content_sha256'] == digest(note['body'])
        )
    return {
        'note_id': str(note['id']),
        'consent_version': int(row['consent_version']) if row is not None else None,
        'revision': int(row['revision']) if row is not None else int(note['rev']),
        'content_sha256': row['content_sha256'] if row is not None else digest(note['body']),
        'approval_id': str(row['approval_id']) if row is not None else None,
        'model': row['model'] if row is not None else None,
        'policy_version': int(row['policy_version']) if row is not None else None,
        'config_version': int(row['config_version']) if row is not None else None,
        'explicit_confirmation': row['explicit_confirmation'] if row is not None else None,
        'granted_by': str(row['granted_by']) if row is not None else None,
        'expires_at': _utc_iso(row['expires_at']) if row is not None else None,
        'revoked_at': _utc_iso(row['revoked_at']) if row is not None and row['revoked_at'] else None,
        'active': active,
    }


def _parse_consent_expiry(raw, now: float) -> datetime:
    if raw is None:
        return datetime.fromtimestamp(now + 3600, tz=timezone.utc)
    if type(raw) is not str or not raw:
        raise HTTPException(400, 'embedding_consent_invalid')
    try:
        parsed = datetime.fromisoformat(raw.replace('Z', '+00:00'))
    except ValueError:
        raise HTTPException(400, 'embedding_consent_invalid') from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    parsed = parsed.astimezone(timezone.utc)
    if parsed.timestamp() <= now:
        raise HTTPException(400, 'embedding_consent_invalid')
    if parsed.timestamp() > now + 365 * 24 * 3600:
        raise HTTPException(400, 'embedding_consent_invalid')
    return parsed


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
                config, envelope, approval_id = _validate_update(c, body, existing)
                if existing is not None:
                    old_approval = (
                        str(existing['approval_id'])
                        if existing['approval_id'] is not None else None
                    )
                    old_tuple = (
                        existing['backend'], bool(existing['external_enabled']),
                        existing['provider'], existing['base_url'], existing['model'],
                        existing['dimension'], bool(existing['allow_loopback']),
                        old_approval,
                    )
                    material = old_tuple != _material_tuple(config, approval_id)
                    config_version = int(existing['config_version']) + (1 if material else 0)
                else:
                    config_version = 1
                if config.backend == MINILM_BACKEND:
                    values = (
                        wid, MINILM_BACKEND, False, MINILM_PROVIDER, '',
                        MINILM_MODEL, MINILM_DIMENSION, '', None, '', False, False,
                        None, config_version, scope.principal.user_id,
                    )
                else:
                    values = (
                        wid, EXTERNAL_BACKEND, True, config.provider, config.base_url,
                        config.model, config.dimension, envelope.ciphertext,
                        envelope.version, envelope.key_id, True,
                        False, approval_id, config_version, scope.principal.user_id,
                    )
                c.execute(
                    '''INSERT INTO embedding_settings(
                         workspace_id,backend,external_enabled,provider,base_url,
                         model,dimension,api_key_ciphertext,api_key_version,
                         api_key_key_id,api_key_present,allow_loopback,approval_id,
                         config_version,updated_at,updated_by
                       ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,now(),%s)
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
                         approval_id=excluded.approval_id,
                         config_version=excluded.config_version,
                         updated_at=now(),
                         updated_by=excluded.updated_by''',
                    values,
                )
                return _current_response(c, scope)
        except LocalCustodyError as exc:
            raise HTTPException(exc.status_code, exc.code) from None

    @app.get('/api/settings/embedding/consents/{note_id}')
    def get_embedding_consent(note_id: str, row=Depends(current)):
        scope = row['scope']
        with db() as c:
            scope.authenticate(c)
            scope.admin(c)
            try:
                nid = str(UUID(note_id))
            except (ValueError, TypeError, AttributeError):
                raise HTTPException(404, 'Note not found') from None
            note = c.execute(
                'SELECT * FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
                (nid, scope.principal.workspace_id),
            ).fetchone()
            if note is None:
                raise HTTPException(404, 'Note not found')
            latest = provider.latest_consent(c, scope.principal.workspace_id, nid)
            return _consent_response(c, scope, note, latest)

    @app.put('/api/settings/embedding/consents/{note_id}')
    def update_embedding_consent(note_id: str, body: dict, row=Depends(write_guard)):
        scope = row['scope']
        if not isinstance(body, dict) or set(body) - _CONSENT_FIELDS:
            raise HTTPException(400, 'embedding_consent_invalid')
        with mutation(scope) as c:
            try:
                nid = str(UUID(note_id))
            except (ValueError, TypeError, AttributeError):
                raise HTTPException(404, 'Note not found') from None
            note = c.execute(
                'SELECT * FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                (nid, scope.principal.workspace_id),
            ).fetchone()
            if note is None:
                raise HTTPException(404, 'Note not found')
            revision = body.get('revision')
            content_sha256 = body.get('content_sha256')
            if (type(revision) is not int or revision != int(note['rev'])
                    or type(content_sha256) is not str
                    or content_sha256 != digest(note['body'])):
                raise HTTPException(409, 'embedding_consent_stale')
            explicit = body.get('explicit_confirmation')
            if explicit not in ('ALLOW_SOURCE_EGRESS', 'REVOKE_SOURCE_EGRESS'):
                raise HTTPException(400, 'embedding_consent_invalid')
            wid = str(scope.principal.workspace_id)
            now = time.time()
            state = provider.load_workspace_state(c, wid, lock=True)
            latest = provider.latest_consent(c, wid, nid, lock=True)
            next_version = int(latest['consent_version']) + 1 if latest is not None else 1
            if explicit == 'ALLOW_SOURCE_EGRESS':
                if (not state.external or not state.approval_id
                        or state.approval_row is None or state.policy_version is None):
                    raise HTTPException(409, 'embedding_approval_required')
                endpoint_url = canonical_external_endpoint(state.config)
                try:
                    provider.validate_approval_for_state(
                        state, endpoint_url=endpoint_url, now=now, require_enabled=False,
                    )
                except SecurityError:
                    raise HTTPException(409, 'embedding_approval_unavailable') from None
                expires_at = _parse_consent_expiry(body.get('expires_at'), now)
                values = (
                    wid, nid, int(note['rev']), content_sha256,
                    state.approval_id, state.config.model,
                    int(state.policy_version), state.config_version,
                    next_version, scope.principal.user_id,
                    'ALLOW_SOURCE_EGRESS', expires_at, None,
                )
            else:
                if state.external and state.approval_id and state.policy_version is not None:
                    approval_id = state.approval_id
                    model = state.config.model
                    policy_version = int(state.policy_version)
                    config_version = state.config_version
                elif latest is not None:
                    approval_id = str(latest['approval_id'])
                    model = latest['model']
                    policy_version = int(latest['policy_version'])
                    config_version = int(latest['config_version'])
                else:
                    raise HTTPException(409, 'embedding_consent_missing')
                revoked_now = datetime.fromtimestamp(now, tz=timezone.utc)
                values = (
                    wid, nid, int(note['rev']), content_sha256,
                    approval_id, model, policy_version, config_version,
                    next_version, scope.principal.user_id,
                    'REVOKE_SOURCE_EGRESS', revoked_now, revoked_now,
                )
            c.execute(
                '''INSERT INTO embedding_consents(
                     workspace_id,note_id,revision,content_sha256,approval_id,
                     model,policy_version,config_version,consent_version,
                     granted_by,explicit_confirmation,expires_at,revoked_at
                   ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
                values,
            )
            saved = provider.latest_consent(c, wid, nid)
            return _consent_response(c, scope, note, saved)
