"""Server-side confirmed derived-artifact adoption with durable idempotency.

Mounted on guarded HTTP routes in ``app/main.py``; default-OFF unless both
``KNOWLEDGE_ADOPTION_ENABLED=1`` and ``DERIVED_ARTIFACTS_ENABLED=1``. Writes
commit atomically with a live audience/declassification review and a durable
confirmation receipt bound to the actor, target note, artifact, reviewed
digests, expected target revision, and restricted source snapshot.
"""
from __future__ import annotations

import contextlib
import dataclasses
import hmac
import os
import re
from uuid import UUID

from fastapi import HTTPException
from psycopg import errors
from psycopg.types.json import Jsonb

from .access import version
from .adoption_audience import review_adoption_audience
from .chunking import sections
from .domain.knowledge import identity
from .knowledge_artifacts import (
    AdoptionPolicyError,
    AdoptionUnavailableError,
    DerivedArtifactError,
    GENERATOR_VERSION,
    SourcePrecondition,
    _compute_adoption_diff,
    _compute_proposal_digest,
    canonical_json_sha256,
    exact_utf8_sha256,
)
from .store import (
    _validate_note_input,
    cleanup_note_objects,
    commit_uploaded_note,
    db,
    upload_note_object,
)
from .workspace_migration import POLICY_LOCK

ADOPTION_ENABLED_ENV = 'KNOWLEDGE_ADOPTION_ENABLED'
DERIVED_ARTIFACTS_ENV = 'DERIVED_ARTIFACTS_ENABLED'
CONFIRMATION_SCHEMA = 'adoption-confirmation-v2'
MAX_SOURCES = 64
MAX_PAYLOAD_BYTES = 65536
MAX_SECTIONS = 64
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_CONFIRM_KEYS = frozenset({
    'derived_artifact_id',
    'derived_artifact_version',
    'canonical_target_note_id',
    'expected_revision',
    'confirmation_digest',
    'audience_diff_digest',
    'mode',
    'human_confirmed',
    'auto_apply',
    'modify_manual_annotations',
    'declassification_confirmed',
})
_PREVIEW_KEYS = frozenset({
    'derived_artifact_id',
    'derived_artifact_version',
    'canonical_target_note_id',
    'expected_revision',
    'mode',
})
_ADOPTION_MODES = frozenset({'append', 'replace_body'})


class AdoptionServiceError(DerivedArtifactError):
    """Sanitized busy/unavailable failure detached from storage internals."""

    CODES = frozenset({'adoption_service_busy', 'adoption_service_unavailable'})

    def __init__(self, code: str, detail: str, *, status_code: int = 503):
        safe_code = code if type(code) is str and code in self.CODES else 'adoption_service_unavailable'
        super().__init__(safe_code, detail, status_code=status_code)


@dataclasses.dataclass(frozen=True)
class _Authoritative:
    workspace_id: str
    artifact_id: str
    artifact_version: int
    payload_sha256: str
    rule_version: str
    schema_version: str
    target_note_id: str
    target_title: str
    target_revision: int
    target_body_sha256: str
    manual_annotations_rev: int
    access_version: int
    mode: str
    sources: tuple[SourcePrecondition, ...]
    proposed_body: str
    proposed_body_sha256: str
    unified_diff: str
    diff_sha256: str
    preserves_bom: bool
    line_ending: str
    ends_with_newline: bool
    proposal_digest: str
    confirmation_digest: str
    audience_diff_digest: str
    declassification_required: bool
    audience_diff: dict
    audience_snapshot: dict


def _raise_detached(error: DerivedArtifactError) -> None:
    try:
        raise error from None
    except DerivedArtifactError:
        error.__context__ = None
        error.__cause__ = None
        error.__suppress_context__ = True
        raise


def _require_enabled() -> None:
    if (
        os.getenv(ADOPTION_ENABLED_ENV) != '1'
        or os.getenv(DERIVED_ARTIFACTS_ENV) != '1'
    ):
        _raise_detached(AdoptionUnavailableError())


def _invalid(detail: str) -> None:
    _raise_detached(AdoptionPolicyError('invalid_adoption_request', detail, status_code=400))


def _stale(detail: str) -> None:
    _raise_detached(AdoptionPolicyError('precondition_stale', detail, status_code=409))


def _denied(detail: str = 'Adoption permission denied') -> None:
    _raise_detached(AdoptionPolicyError('write_denied', detail, status_code=403))


def _canonical_uuid(value: object, field: str) -> str:
    if type(value) is not str:
        _invalid(f'Invalid {field}')
    try:
        parsed = str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        _invalid(f'Invalid {field}')
    if parsed != value:
        _invalid(f'Invalid {field}')
    return parsed


def _positive_int(value: object, field: str) -> int:
    if type(value) is not int or value < 1:
        _invalid(f'Invalid {field}')
    return value


def _parse_common(body: object, keys: frozenset[str]) -> dict:
    if not isinstance(body, dict):
        _invalid('Exact adoption request fields required')
    if set(body) != keys:
        _invalid('Exact adoption request fields required')
    artifact_id = _canonical_uuid(body['derived_artifact_id'], 'derived_artifact_id')
    artifact_version = _positive_int(body['derived_artifact_version'], 'derived_artifact_version')
    target_id = _canonical_uuid(body['canonical_target_note_id'], 'canonical_target_note_id')
    expected_revision = _positive_int(body['expected_revision'], 'expected_revision')
    mode = body['mode']
    if type(mode) is not str or mode not in _ADOPTION_MODES:
        _invalid('Unsupported adoption mode')
    return {
        'derived_artifact_id': artifact_id,
        'derived_artifact_version': artifact_version,
        'canonical_target_note_id': target_id,
        'expected_revision': expected_revision,
        'mode': mode,
    }


def _parse_confirm(body: object) -> dict:
    if not isinstance(body, dict):
        _invalid('Exact adoption confirmation fields required')
    if set(body) - _CONFIRM_KEYS:
        _invalid('Exact adoption confirmation fields required')
    missing = _CONFIRM_KEYS - set(body)
    if missing & {'confirmation_digest', 'expected_revision', 'audience_diff_digest'}:
        _invalid('Explicit confirmation_digest, audience_diff_digest and expected_revision are required')
    if missing:
        _invalid('Exact adoption confirmation fields required')
    parsed = _parse_common(body, _CONFIRM_KEYS)
    digest = body['confirmation_digest']
    if type(digest) is not str or not digest.strip():
        _invalid('Explicit confirmation_digest, audience_diff_digest and expected_revision are required')
    if not _SHA256_RE.fullmatch(digest):
        _invalid('Invalid confirmation_digest')
    audience_digest = body['audience_diff_digest']
    if type(audience_digest) is not str or not _SHA256_RE.fullmatch(audience_digest):
        _invalid('Invalid audience_diff_digest')
    if type(body['declassification_confirmed']) is not bool:
        _invalid('Invalid declassification_confirmed')
    if body['human_confirmed'] is not True or type(body['human_confirmed']) is not bool:
        _raise_detached(
            AdoptionPolicyError(
                'human_confirmation_required',
                'Explicit human confirmation is required',
                status_code=409,
            )
        )
    if body['auto_apply'] is not False or type(body['auto_apply']) is not bool:
        _raise_detached(
            AdoptionPolicyError(
                'automatic_write_forbidden',
                'Automatic canonical writes are strictly forbidden',
                status_code=409,
            )
        )
    if (body['modify_manual_annotations'] is not False
            or type(body['modify_manual_annotations']) is not bool):
        _raise_detached(
            AdoptionPolicyError(
                'manual_annotations_protected',
                'Derived adoption cannot modify manual annotations',
                status_code=409,
            )
        )
    parsed.update({
        'confirmation_digest': digest,
        'audience_diff_digest': audience_digest,
        'human_confirmed': True,
        'auto_apply': False,
        'modify_manual_annotations': False,
        'declassification_confirmed': body['declassification_confirmed'],
    })
    return parsed


@contextlib.contextmanager
def _transaction(scope, *, write: bool):
    try:
        with db() as c:
            c.execute("SET LOCAL lock_timeout='3s'")
            c.execute("SET LOCAL statement_timeout='15s'")
            c.execute('SELECT pg_advisory_xact_lock' + ('' if write else '_shared') + '(%s)', (POLICY_LOCK,))
            scope.authenticate(c)
            scope.member(c)
            member = c.execute(
                'SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (scope.principal.workspace_id, scope.principal.user_id),
            ).fetchone()
            if not member or member['role'] not in ('owner', 'editor'):
                _raise_detached(
                    AdoptionPolicyError(
                        'write_denied',
                        'Workspace editor or owner role is required',
                        status_code=403,
                    )
                )
            yield c
            scope.stamp(c)
    except (DerivedArtifactError, HTTPException):
        raise
    except (errors.LockNotAvailable, errors.QueryCanceled):
        _raise_detached(AdoptionServiceError('adoption_service_busy', 'Adoption service busy', status_code=503))
    except Exception:
        _raise_detached(
            AdoptionServiceError('adoption_service_unavailable', 'Adoption service unavailable', status_code=503)
        )


def _load_prior(c, scope, parsed: dict):
    return c.execute(
        '''SELECT * FROM knowledge_adoption_confirmations
           WHERE workspace_id=%s AND user_id=%s AND target_note_id=%s
             AND derived_artifact_id=%s AND confirmation_digest=%s AND expected_revision=%s''',
        (
            scope.principal.workspace_id,
            scope.principal.user_id,
            parsed['canonical_target_note_id'],
            parsed['derived_artifact_id'],
            parsed['confirmation_digest'],
            parsed['expected_revision'],
        ),
    ).fetchone()


def _replay_result(c, scope, prior, request_hash: str) -> dict:
    wid = scope.principal.workspace_id
    if str(prior['workspace_id']) != wid:
        _denied('Adoption permission denied')
    source_rows = c.execute(
        '''SELECT note_id FROM artifact_sources
           WHERE workspace_id=%s AND artifact_id=%s AND version=%s''',
        (wid, prior['derived_artifact_id'], prior['derived_artifact_version']),
    ).fetchall()
    if not source_rows or len(source_rows) > MAX_SOURCES:
        _denied('Adoption permission denied')
    source_ids = {str(row['note_id']) for row in source_rows}
    if len(source_ids) != len(source_rows):
        _denied('Adoption permission denied')
    if not source_ids <= set(scope.ids(c, 'read')):
        _denied('Adoption permission denied')
    if str(prior['target_note_id']) not in set(scope.ids(c, 'write')):
        _denied('Adoption permission denied')
    if prior['audience_diff_digest'] is None or prior['audience_snapshot'] is None:
        _raise_detached(
            AdoptionPolicyError(
                'precondition_stale',
                'Legacy adoption receipt cannot be replayed; renewed confirmation required',
                status_code=409,
            )
        )
    if prior['status'] != 'committed':
        _raise_detached(
            AdoptionServiceError('adoption_service_unavailable', 'Adoption service unavailable', status_code=503)
        )
    if not hmac.compare_digest(str(prior['request_sha256']), request_hash):
        _raise_detached(
            AdoptionPolicyError(
                'confirmation_digest_mismatch',
                'Conflicting adoption confirmation payload',
                status_code=409,
            )
        )
    result = prior['result']
    if not isinstance(result, dict):
        _raise_detached(
            AdoptionServiceError('adoption_service_unavailable', 'Adoption service unavailable', status_code=503)
        )
    return dict(result)


def _load_authoritative(
    c,
    scope,
    parsed: dict,
) -> _Authoritative:
    wid = scope.principal.workspace_id
    aid = parsed['derived_artifact_id']
    artifact_version = parsed['derived_artifact_version']
    target_id = parsed['canonical_target_note_id']
    expected_revision = parsed['expected_revision']
    mode = parsed['mode']

    # Live authorization precedes artifact/head/dependency/freshness 409s so a
    # revoked source or target writer always receives the sanitized 403.
    writable = set(scope.ids(c, 'write'))
    if target_id not in writable:
        _denied('Live write permission on target note is required')
    target = c.execute(
        '''SELECT id,workspace_id,title,body,rev,deleted FROM notes
           WHERE id=%s AND workspace_id=%s AND NOT deleted''',
        (target_id, wid),
    ).fetchone()
    if not target:
        _denied('Live write permission on target note is required')

    source_index = c.execute(
        '''SELECT note_id FROM artifact_sources
           WHERE workspace_id=%s AND artifact_id=%s AND version=%s
           ORDER BY note_id''',
        (wid, aid, artifact_version),
    ).fetchall()
    if not source_index or len(source_index) > MAX_SOURCES:
        _stale('Derived artifact sources are unavailable; renewed preview required')
    source_ids = {str(source['note_id']) for source in source_index}
    if len(source_ids) != len(source_index):
        _stale('Derived artifact sources are unavailable; renewed preview required')
    readable = set(scope.ids(c, 'read'))
    if not source_ids <= readable:
        _denied('Live access to every supporting source is required')
    head = c.execute(
        'SELECT version,status FROM artifact_heads WHERE workspace_id=%s AND artifact_id=%s',
        (wid, aid),
    ).fetchone()
    if not head or head['status'] != 'current' or int(head['version']) != artifact_version:
        _stale('Derived artifact version is stale or invalidated; renewed preview required')
    row = c.execute(
        '''SELECT rule_version,schema_version,payload,payload_sha256
           FROM artifact_versions WHERE workspace_id=%s AND artifact_id=%s AND version=%s''',
        (wid, aid, artifact_version),
    ).fetchone()
    if not row:
        _stale('Derived artifact version is stale or invalidated; renewed preview required')

    source_rows = c.execute(
        '''SELECT note_id,revision,content_sha256,projection_sha256,sections
           FROM artifact_sources WHERE workspace_id=%s AND artifact_id=%s AND version=%s
           ORDER BY note_id''',
        (wid, aid, artifact_version),
    ).fetchall()
    if not source_rows or len(source_rows) > MAX_SOURCES:
        _stale('Derived artifact sources are unavailable; renewed preview required')
    if {str(source['note_id']) for source in source_rows} != source_ids:
        _stale('Derived artifact sources are unavailable; renewed preview required')
    for dep in c.execute(
        '''SELECT dependency_id,dependency_version FROM artifact_dependencies
           WHERE workspace_id=%s AND artifact_id=%s AND version=%s''',
        (wid, aid, artifact_version),
    ).fetchall():
        dep_head = c.execute(
            'SELECT version,status FROM artifact_heads WHERE workspace_id=%s AND artifact_id=%s',
            (wid, dep['dependency_id']),
        ).fetchone()
        if (not dep_head or dep_head['status'] != 'current'
                or int(dep_head['version']) != int(dep['dependency_version'])):
            _stale('Artifact dependency changed; renewed preview required')

    source_notes = {
        str(note['id']): note
        for note in c.execute(
            '''SELECT id,workspace_id,title,body,rev,deleted FROM notes
               WHERE workspace_id=%s AND id=ANY(%s::uuid[])''',
            (wid, sorted(source_ids)),
        ).fetchall()
    }
    preconditions: list[SourcePrecondition] = []
    for source in source_rows:
        note_id = str(source['note_id'])
        note = source_notes.get(note_id)
        if not note or note['deleted'] or str(note['workspace_id']) != wid:
            _stale('Supporting source changed; renewed preview required')
        live = identity(note, 0)
        if (int(note['rev']) != int(source['revision'])
                or live['content_sha256'] != source['content_sha256']
                or live['projection_sha256'] != source['projection_sha256']):
            _stale('Supporting source changed; renewed preview required')
        stored_sections = source['sections']
        if type(stored_sections) is not list or not stored_sections or len(stored_sections) > MAX_SECTIONS:
            _stale('Supporting source changed; renewed preview required')
        available = {
            (section['content_hash'], section['anchor'], section['start_line'], section['end_line'])
            for section in sections(note['body'])
        }
        for entry in stored_sections:
            if (not isinstance(entry, dict)
                    or set(entry) != {'content_hash', 'anchor', 'start_line', 'end_line'}
                    or type(entry['content_hash']) is not str
                    or type(entry['anchor']) is not str
                    or type(entry['start_line']) is not int
                    or type(entry['end_line']) is not int):
                _stale('Supporting source changed; renewed preview required')
            key = (entry['content_hash'], entry['anchor'], entry['start_line'], entry['end_line'])
            if key not in available:
                _stale('Supporting source changed; renewed preview required')
        preconditions.append(
            SourcePrecondition(
                note_id=note_id,
                revision=int(note['rev']),
                body_sha256=str(source['content_sha256']),
            )
        )

    if int(target['rev']) != expected_revision:
        _stale('Target canonical revision changed; renewed preview required')

    manual = c.execute('SELECT rev FROM manual_annotations WHERE note_id=%s', (target_id,)).fetchone()
    manual_rev = int(manual['rev']) if manual else 0
    payload = row['payload']
    if not isinstance(payload, dict) or canonical_json_sha256(payload) != row['payload_sha256']:
        _stale('Derived artifact payload is unavailable; renewed preview required')
    markdown = payload.get('markdown')
    if type(markdown) is not str or not markdown:
        _stale('Derived artifact payload is unavailable; renewed preview required')
    try:
        markdown_bytes = markdown.encode('utf-8')
    except UnicodeError:
        _stale('Derived artifact payload is unavailable; renewed preview required')
    if not markdown_bytes or len(markdown_bytes) > MAX_PAYLOAD_BYTES:
        _stale('Derived artifact payload is unavailable; renewed preview required')
    target_body = target['body']
    (
        proposed_body,
        proposed_body_sha256,
        unified_diff,
        diff_sha256,
        preserves_bom,
        line_ending,
        ends_with_newline,
    ) = _compute_adoption_diff(
        target_body,
        markdown,
        mode=mode,
        target_note_id=target_id,
        target_revision=expected_revision,
    )
    target_body_sha256 = exact_utf8_sha256(target_body)
    access_version = version(c)
    review = review_adoption_audience(
        c,
        scope=scope,
        workspace_id=wid,
        artifact_id=aid,
        artifact_version=artifact_version,
        target_note_id=target_id,
    )
    proposal_digest = _compute_proposal_digest(
        workspace_id=wid,
        derived_artifact_id=aid,
        derived_artifact_version=artifact_version,
        derived_payload_sha256=row['payload_sha256'],
        generator_version=GENERATOR_VERSION,
        rule_version=row['rule_version'],
        schema_version=row['schema_version'],
        canonical_target_note_id=target_id,
        expected_target_revision=expected_revision,
        expected_target_body_sha256=target_body_sha256,
        expected_manual_annotations_rev=manual_rev,
        mode=mode,
        proposed_body_sha256=proposed_body_sha256,
        diff_sha256=diff_sha256,
        preserves_bom=preserves_bom,
        line_ending=line_ending,
        ends_with_newline=ends_with_newline,
        required_access_version=access_version,
        manual_annotations_untouched=True,
        requires_human_confirmation=True,
        automatic_write_allowed=False,
        source_preconditions=tuple(preconditions),
    )
    confirmation_digest = canonical_json_sha256({
        'schema_version': CONFIRMATION_SCHEMA,
        'proposal_digest': proposal_digest,
        'audience_diff_digest': review.digest,
        'declassification_required': review.declassification_required,
        'actor_user_id': scope.principal.user_id,
        'workspace_id': wid,
    })
    return _Authoritative(
        workspace_id=wid,
        artifact_id=aid,
        artifact_version=artifact_version,
        payload_sha256=str(row['payload_sha256']),
        rule_version=str(row['rule_version']),
        schema_version=str(row['schema_version']),
        target_note_id=target_id,
        target_title=target['title'],
        target_revision=expected_revision,
        target_body_sha256=target_body_sha256,
        manual_annotations_rev=manual_rev,
        access_version=access_version,
        mode=mode,
        sources=tuple(preconditions),
        proposed_body=proposed_body,
        proposed_body_sha256=proposed_body_sha256,
        unified_diff=unified_diff,
        diff_sha256=diff_sha256,
        preserves_bom=preserves_bom,
        line_ending=line_ending,
        ends_with_newline=ends_with_newline,
        proposal_digest=proposal_digest,
        confirmation_digest=confirmation_digest,
        audience_diff_digest=review.digest,
        declassification_required=review.declassification_required,
        audience_diff=review.summary,
        audience_snapshot=review.snapshot,
    )


def _proposal_dict(snapshot: _Authoritative) -> dict:
    return {
        'workspace_id': snapshot.workspace_id,
        'derived_artifact_id': snapshot.artifact_id,
        'derived_artifact_version': snapshot.artifact_version,
        'derived_payload_sha256': snapshot.payload_sha256,
        'generator_version': GENERATOR_VERSION,
        'rule_version': snapshot.rule_version,
        'schema_version': snapshot.schema_version,
        'canonical_target_note_id': snapshot.target_note_id,
        'expected_target_revision': snapshot.target_revision,
        'expected_revision': snapshot.target_revision,
        'expected_target_body_sha256': snapshot.target_body_sha256,
        'expected_manual_annotations_rev': snapshot.manual_annotations_rev,
        'mode': snapshot.mode,
        'proposed_body_sha256': snapshot.proposed_body_sha256,
        'unified_diff': snapshot.unified_diff,
        'diff_sha256': snapshot.diff_sha256,
        'preserves_bom': snapshot.preserves_bom,
        'line_ending': snapshot.line_ending,
        'ends_with_newline': snapshot.ends_with_newline,
        'source_preconditions': [
            {
                'note_id': source.note_id,
                'revision': source.revision,
                'body_sha256': source.body_sha256,
            }
            for source in snapshot.sources
        ],
        'required_access_version': snapshot.access_version,
        'manual_annotations_untouched': True,
        'requires_human_confirmation': True,
        'automatic_write_allowed': False,
        'sharing_policy_gate_pending': False,
        'execution_status': 'confirmation_gated',
        'proposal_digest': snapshot.proposal_digest,
        'confirmation_digest': snapshot.confirmation_digest,
        'audience_diff_digest': snapshot.audience_diff_digest,
        'declassification_required': snapshot.declassification_required,
        'audience_diff': snapshot.audience_diff,
    }


def _verify_confirmation(snapshot: _Authoritative, parsed: dict) -> None:
    if not hmac.compare_digest(snapshot.confirmation_digest, parsed['confirmation_digest']):
        _raise_detached(
            AdoptionPolicyError(
                'confirmation_digest_mismatch',
                'Confirmation digest does not match reviewed proposal',
                status_code=409,
            )
        )
    if not hmac.compare_digest(snapshot.audience_diff_digest, parsed['audience_diff_digest']):
        _raise_detached(
            AdoptionPolicyError(
                'confirmation_digest_mismatch',
                'Reviewed audience does not match the current proposal',
                status_code=409,
            )
        )
    if snapshot.declassification_required and not parsed['declassification_confirmed']:
        _raise_detached(
            AdoptionPolicyError(
                'human_confirmation_required',
                'Explicit declassification confirmation is required',
                status_code=409,
            )
        )
    if not snapshot.declassification_required and parsed['declassification_confirmed']:
        _raise_detached(
            AdoptionPolicyError(
                'confirmation_digest_mismatch',
                'Declassification confirmation does not match the reviewed audience',
                status_code=409,
            )
        )


def attach_final_access_check(scope, body) -> None:
    """Register PolicyBoundary final live reauthorization for adoption calls."""
    if scope.state is None or not isinstance(body, dict):
        return
    try:
        aid = _canonical_uuid(body.get('derived_artifact_id'), 'derived_artifact_id')
        artifact_version = _positive_int(
            body.get('derived_artifact_version'), 'derived_artifact_version',
        )
        target = _canonical_uuid(
            body.get('canonical_target_note_id'), 'canonical_target_note_id',
        )
    except DerivedArtifactError:
        return

    def check(c):
        member = c.execute(
            'SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
            (scope.principal.workspace_id, scope.principal.user_id),
        ).fetchone()
        if not member or member['role'] not in ('owner', 'editor'):
            raise HTTPException(403, 'Workspace editor or owner role is required')
        if target not in set(scope.ids(c, 'write')):
            raise HTTPException(403, 'Live write permission on target note is required')
        rows = c.execute(
            '''SELECT note_id FROM artifact_sources
               WHERE workspace_id=%s AND artifact_id=%s AND version=%s''',
            (scope.principal.workspace_id, aid, artifact_version),
        ).fetchall()
        source_ids = {str(row['note_id']) for row in rows}
        if not source_ids or len(source_ids) != len(rows):
            raise HTTPException(403, 'Live access to every supporting source is required')
        if not source_ids <= set(scope.ids(c, 'read')):
            raise HTTPException(403, 'Live access to every supporting source is required')
        raise HTTPException(409, 'Access changed; retry request')

    scope.state['agent_check'] = check


def preview(body: dict, scope) -> dict:
    """Issue a reviewable, non-mutating proposal digest behind the same gate."""
    _require_enabled()
    parsed = _parse_common(body, _PREVIEW_KEYS)
    with _transaction(scope, write=False) as c:
        snapshot = _load_authoritative(c, scope, parsed)
    return {'proposal': _proposal_dict(snapshot)}


def confirm(body: dict, scope) -> dict:
    """Commit one explicitly confirmed adoption atomically with a durable receipt."""
    _require_enabled()
    parsed = _parse_confirm(body)
    request_hash = canonical_json_sha256(parsed)
    upload_ledger: list = []
    uploaded_key = None
    commit_attempted = False
    applied = False
    result: dict = {}
    try:
        # Phase 1: short preflight read; returns prior committed receipt if present.
        with _transaction(scope, write=False) as c:
            prior = _load_prior(c, scope, parsed)
            if prior is not None:
                return _replay_result(c, scope, prior, request_hash)
            snapshot = _load_authoritative(c, scope, parsed)
            _verify_confirmation(snapshot, parsed)
            try:
                _validate_note_input(snapshot.target_title, snapshot.proposed_body)
            except ValueError:
                _invalid('Proposed note content is invalid')

        # Phase 2: external immutable content upload strictly outside POLICY_LOCK.
        new_revision = parsed['expected_revision'] + 1
        _, uploaded_key = upload_note_object(
            snapshot.target_note_id,
            new_revision,
            snapshot.proposed_body,
            ledger=upload_ledger,
        )

        # Phase 3: short exclusive-lock revalidation and atomic commit.
        with _transaction(scope, write=True) as c:
            prior = _load_prior(c, scope, parsed)
            if prior is not None:
                result = _replay_result(c, scope, prior, request_hash)
                applied = False
            else:
                locked = _load_authoritative(c, scope, parsed)
                _verify_confirmation(locked, parsed)
                if (locked != snapshot or locked.proposed_body_sha256 != snapshot.proposed_body_sha256):
                    _stale('Adoption preconditions changed; renewed preview required')
                if c.execute(
                    'SELECT 1 FROM collaboration_documents WHERE note_id=%s',
                    (snapshot.target_note_id,),
                ).fetchone():
                    _stale('Collaborative document requires renewed preview')
                try:
                    commit_uploaded_note(
                        snapshot.target_title,
                        snapshot.proposed_body,
                        uploaded_key,
                        connection=c,
                        note_id=snapshot.target_note_id,
                        expected=parsed['expected_revision'],
                        deleted=False,
                        scope=scope,
                        acquire_lock=False,
                        verify_scope=True,
                        stamp_scope=False,
                    )
                except RuntimeError as exc:
                    if str(exc) == 'collaboration_required':
                        _stale('Collaborative document requires renewed preview')
                    _stale('Target canonical revision changed; renewed preview required')
                except LookupError:
                    _stale('Target canonical revision changed; renewed preview required')
                result = {
                    'status': 'committed',
                    'execution_status': 'committed',
                    'proposal_digest': snapshot.proposal_digest,
                    'confirmation_digest': snapshot.confirmation_digest,
                    'audience_diff_digest': snapshot.audience_diff_digest,
                    'declassification_required': snapshot.declassification_required,
                    'declassification_confirmed': parsed['declassification_confirmed'],
                    'target_note_id': snapshot.target_note_id,
                    'derived_artifact_id': snapshot.artifact_id,
                    'derived_artifact_version': snapshot.artifact_version,
                    'mode': snapshot.mode,
                    'expected_revision': parsed['expected_revision'],
                    'revision': new_revision,
                }
                c.execute(
                    '''INSERT INTO knowledge_adoption_confirmations(
                         workspace_id,user_id,target_note_id,derived_artifact_id,
                         derived_artifact_version,confirmation_digest,expected_revision,
                         mode,request_sha256,status,result,committed_revision,
                         declassification_confirmed,audience_diff_digest,audience_snapshot)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,'committed',%s,%s,%s,%s,%s)''',
                    (
                        snapshot.workspace_id,
                        scope.principal.user_id,
                        snapshot.target_note_id,
                        snapshot.artifact_id,
                        snapshot.artifact_version,
                        snapshot.confirmation_digest,
                        parsed['expected_revision'],
                        snapshot.mode,
                        request_hash,
                        Jsonb(result),
                        new_revision,
                        parsed['declassification_confirmed'],
                        snapshot.audience_diff_digest,
                        Jsonb(snapshot.audience_snapshot),
                    ),
                )
                applied = True
                commit_attempted = True
        if not applied:
            cleanup_note_objects(upload_ledger)
        return result
    except BaseException as error:
        if upload_ledger and not commit_attempted:
            cleanup_note_objects(upload_ledger)
        if isinstance(error, (DerivedArtifactError, HTTPException)) or not isinstance(error, Exception):
            raise
        _raise_detached(
            AdoptionServiceError('adoption_service_unavailable', 'Adoption service unavailable', status_code=503)
        )
