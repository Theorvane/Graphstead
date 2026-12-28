"""Pure derived-artifact provenance, publication, live-exposure, and preview gating.

Pure Python domain/contract module with zero network, provider, database,
filesystem, environment, or canonical-write calls. Existing live HTTP routes
(`app/main.py`), mock-only A2 connectors (`app/llm/`), and unconditional
adoption-404 handlers (`app/artifact_adoption.py`) remain untouched and active.

Persisted epochs or statuses never grant access. Every publication, read,
search, and preview-contract check evaluates live `access_version`, workspace
scope, and the live intersection of permissions across every transitive source,
failing closed with zero hidden-source metadata leakage.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import difflib
from enum import Enum
import hashlib
import json
import re
from typing import Callable, Iterable, Mapping
from uuid import UUID

from .chunking import sections as extract_sections
from .domain.knowledge import digest as utf8_sha256

GENERATOR_VERSION = 'local-derived-gating-v1'
RULE_VERSION = 'local-excerpts-signals-v1'
SCHEMA_VERSION = 'derived-artifact-v1'

ALLOWED_KINDS = frozenset({'wiki', 'summary', 'ontology'})
ALLOWED_ROLES = frozenset({'owner', 'editor', 'viewer'})
ALLOWED_ADOPTION_MODES = frozenset({'append', 'replace_body'})

MAX_DEPTH = 8
MAX_NODES = 32
MAX_SOURCES = 64
MAX_SECTIONS_PER_SOURCE = 64
MAX_DEPENDENCIES = 32
MAX_BYTES = 65536
MAX_SEARCH_RESULTS = 20
MAX_QUERY_LENGTH = 500

_VERSION_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$')
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_ANCHOR_RE = re.compile(r'^[\w-]{1,128}$')


class ArtifactStatus(str, Enum):
    CURRENT = 'current'
    INVALIDATED = 'invalidated'


class DerivedArtifactError(Exception):
    """Base error with fixed code and sanitized message."""

    def __init__(self, code: str, detail: str, *, status_code: int = 400):
        self.code = code
        self.detail = detail
        self.status_code = status_code
        super().__init__(detail)


class PublicationGateError(DerivedArtifactError):
    """Fixed-code rejection during derived-artifact manifest validation/publication."""

    CODES = frozenset({
        'invalid_manifest',
        'stale_source',
        'hash_mismatch',
        'dependency_cycle',
        'invalid_dependency',
        'version_conflict',
        'access_denied',
    })

    def __init__(self, code: str, detail: str, *, status_code: int = 400):
        safe_code = code if type(code) is str and code in self.CODES else 'invalid_manifest'
        super().__init__(safe_code, detail, status_code=status_code)


class ArtifactUnavailableError(DerivedArtifactError):
    """Generic fail-closed exposure error leaking zero hidden-source metadata."""

    def __init__(self) -> None:
        super().__init__('artifact_unavailable', 'Artifact unavailable', status_code=404)


class AdoptionUnavailableError(DerivedArtifactError):
    """Unconditional default-OFF / deferred adoption 404 guard."""

    def __init__(self) -> None:
        super().__init__('adoption_unavailable', 'Adoption unavailable', status_code=404)


class AdoptionPolicyError(DerivedArtifactError):
    """Rejection for forbidden automatic writes, missing confirmation, or stale preconditions."""

    CODES = frozenset({
        'adoption_deferred_404',
        'automatic_write_forbidden',
        'human_confirmation_required',
        'manual_annotations_protected',
        'invalid_adoption_request',
        'confirmation_digest_mismatch',
        'precondition_stale',
        'write_denied',
    })

    def __init__(self, code: str, detail: str, *, status_code: int = 409):
        safe_code = code if type(code) is str and code in self.CODES else 'invalid_adoption_request'
        super().__init__(safe_code, detail, status_code=status_code)


class _LiveProviderFailure(Exception):
    """Internal sentinel ensuring mid-search provider failures abort the search."""


def _raise_detached(error: DerivedArtifactError) -> None:
    """Raise a fresh sanitized error detached from any internal exception graph."""
    try:
        raise error from None
    except DerivedArtifactError:
        error.__context__ = None
        error.__cause__ = None
        error.__suppress_context__ = True
        raise


def canonical_json_sha256(value: object) -> str:
    """Deterministic SHA-256 of canonical UTF-8 JSON without key-order drift."""
    encoded = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def exact_utf8_sha256(text: str) -> str:
    """Exact UTF-8 byte digest with zero BOM/CRLF/Unicode normalization."""
    if type(text) is not str:
        _raise_detached(PublicationGateError('invalid_manifest', 'Text value must be a string'))
    try:
        return utf8_sha256(text)
    except UnicodeError:
        _raise_detached(PublicationGateError('invalid_manifest', 'Text value must be valid UTF-8'))
        raise  # pragma: no cover


def _validate_uuid(value: object, field_name: str) -> str:
    if type(value) is not str:
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be a canonical UUID'))
    try:
        parsed = str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be a canonical UUID'))
        raise  # pragma: no cover
    if parsed != value:
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be lowercase canonical UUID'))
    return parsed


def _validate_version_token(value: object, field_name: str) -> str:
    if type(value) is not str or not _VERSION_RE.fullmatch(value):
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be a non-empty version token'))
    return value


def _validate_sha256(value: object, field_name: str) -> str:
    if type(value) is not str or not _SHA256_RE.fullmatch(value):
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be a 64-char hex SHA-256'))
    return value


def _validate_positive_int(value: object, field_name: str) -> int:
    if type(value) is not int or value < 1:
        _raise_detached(PublicationGateError('invalid_manifest', f'{field_name} must be a positive integer'))
    return value


@dataclass(frozen=True)
class SectionProvenance:
    """Exact revision-bound section hash and line provenance."""

    anchor: str
    start_line: int
    end_line: int
    content_sha256: str

    def validate(self) -> None:
        if type(self.anchor) is not str or not _ANCHOR_RE.fullmatch(self.anchor):
            _raise_detached(PublicationGateError('invalid_manifest', 'Section anchor is invalid'))
        _validate_positive_int(self.start_line, 'start_line')
        _validate_positive_int(self.end_line, 'end_line')
        if self.end_line < self.start_line:
            _raise_detached(PublicationGateError('invalid_manifest', 'Section end_line precedes start_line'))
        _validate_sha256(self.content_sha256, 'section content_sha256')

    def citation_id(self, note_id: str, revision: int) -> str:
        return f'wiki:{note_id}:r{revision}:{self.anchor}:{self.content_sha256[:12]}'

    def key(self) -> tuple[str, str, int, int]:
        return (self.content_sha256, self.anchor, self.start_line, self.end_line)

    def to_record(self) -> dict[str, object]:
        return {
            'anchor': self.anchor,
            'start_line': self.start_line,
            'end_line': self.end_line,
            'content_sha256': self.content_sha256,
        }


@dataclass(frozen=True)
class SourceProvenance:
    """Exact canonical source UUID, revision, UTF-8 body SHA-256, and section hashes."""

    note_id: str
    revision: int
    body_sha256: str
    sections: tuple[SectionProvenance, ...]
    projection_sha256: str | None = None

    def validate(self) -> None:
        _validate_uuid(self.note_id, 'source.note_id')
        _validate_positive_int(self.revision, 'source.revision')
        _validate_sha256(self.body_sha256, 'source.body_sha256')
        if self.projection_sha256 is not None:
            _validate_sha256(self.projection_sha256, 'source.projection_sha256')
        if (type(self.sections) is not tuple or not self.sections
                or len(self.sections) > MAX_SECTIONS_PER_SOURCE):
            _raise_detached(PublicationGateError('invalid_manifest', 'Source requires bounded non-empty section provenance'))
        seen_keys: set[tuple[str, str, int, int]] = set()
        for section in self.sections:
            if type(section) is not SectionProvenance:
                _raise_detached(PublicationGateError('invalid_manifest', 'Invalid section provenance entry'))
            section.validate()
            key = section.key()
            if key in seen_keys:
                _raise_detached(PublicationGateError('invalid_manifest', 'Duplicate section provenance entry'))
            seen_keys.add(key)


@dataclass(frozen=True)
class ArtifactDependency:
    """Explicit pinned upstream derived-artifact dependency."""

    artifact_id: str
    version: int

    def validate(self) -> None:
        _validate_uuid(self.artifact_id, 'dependency.artifact_id')
        _validate_positive_int(self.version, 'dependency.version')


@dataclass(frozen=True)
class DerivedArtifactManifest:
    """Typed derived-artifact manifest with explicit versions, provenance, and DAG edges."""

    artifact_id: str
    version: int
    workspace_id: str
    kind: str
    generator_version: str
    rule_version: str
    schema_version: str
    sources: tuple[SourceProvenance, ...]
    dependencies: tuple[ArtifactDependency, ...]
    payload_markdown: str = field(repr=False)
    payload_sha256: str
    untrusted_data: bool = True
    interpretation: str = 'Local Markdown excerpts/signals only; no entity/fact extraction'

    def validate_structure(self) -> None:
        _validate_uuid(self.artifact_id, 'artifact_id')
        _validate_positive_int(self.version, 'version')
        _validate_uuid(self.workspace_id, 'workspace_id')
        if type(self.kind) is not str or self.kind not in ALLOWED_KINDS:
            _raise_detached(PublicationGateError('invalid_manifest', 'Unsupported derived artifact kind'))
        _validate_version_token(self.generator_version, 'generator_version')
        _validate_version_token(self.rule_version, 'rule_version')
        _validate_version_token(self.schema_version, 'schema_version')
        if type(self.sources) is not tuple or len(self.sources) > MAX_SOURCES:
            _raise_detached(PublicationGateError('invalid_manifest', 'Invalid source provenance tuple'))
        if type(self.dependencies) is not tuple or len(self.dependencies) > MAX_DEPENDENCIES:
            _raise_detached(PublicationGateError('invalid_manifest', 'Invalid dependency tuple'))
        if not self.sources and not self.dependencies:
            _raise_detached(PublicationGateError('invalid_manifest', 'Manifest requires at least one source or dependency'))
        if type(self.untrusted_data) is not bool or not self.untrusted_data:
            _raise_detached(PublicationGateError('invalid_manifest', 'Derived artifacts must be marked untrusted_data=True'))
        if type(self.interpretation) is not str or not self.interpretation.strip() or len(self.interpretation) > 256:
            _raise_detached(PublicationGateError('invalid_manifest', 'Interpretation label is required'))
        if type(self.payload_markdown) is not str:
            _raise_detached(PublicationGateError('invalid_manifest', 'Payload markdown must be a string'))
        try:
            payload_bytes = self.payload_markdown.encode('utf-8')
        except UnicodeError:
            _raise_detached(PublicationGateError('invalid_manifest', 'Payload markdown must be valid UTF-8'))
            raise  # pragma: no cover
        if not payload_bytes or len(payload_bytes) > MAX_BYTES:
            _raise_detached(PublicationGateError('invalid_manifest', 'Payload markdown must be non-empty and within byte budget'))
        _validate_sha256(self.payload_sha256, 'payload_sha256')
        if hashlib.sha256(payload_bytes).hexdigest() != self.payload_sha256:
            _raise_detached(PublicationGateError('hash_mismatch', 'Payload SHA-256 does not match exact UTF-8 payload bytes'))

        seen_sources: set[str] = set()
        for source in self.sources:
            if type(source) is not SourceProvenance:
                _raise_detached(PublicationGateError('invalid_manifest', 'Invalid source provenance entry'))
            source.validate()
            if source.note_id in seen_sources:
                _raise_detached(PublicationGateError('invalid_manifest', 'Duplicate direct source in manifest'))
            seen_sources.add(source.note_id)

        seen_deps: set[str] = set()
        for dep in self.dependencies:
            if type(dep) is not ArtifactDependency:
                _raise_detached(PublicationGateError('invalid_manifest', 'Invalid artifact dependency entry'))
            dep.validate()
            if dep.artifact_id == self.artifact_id:
                _raise_detached(PublicationGateError('dependency_cycle', 'Artifact cannot depend on itself'))
            if dep.artifact_id in seen_deps:
                _raise_detached(PublicationGateError('invalid_manifest', 'Duplicate artifact dependency'))
            seen_deps.add(dep.artifact_id)


@dataclass(frozen=True)
class CanonicalSourceState:
    """Immutable snapshot of a canonical note; canonical Markdown is never mutated here."""

    workspace_id: str
    note_id: str
    revision: int
    body: str = field(repr=False)
    title: str = field(default='', repr=False)
    deleted: bool = False
    manual_annotations_rev: int = 0

    def validate(self) -> None:
        _validate_uuid(self.workspace_id, 'canonical.workspace_id')
        _validate_uuid(self.note_id, 'canonical.note_id')
        _validate_positive_int(self.revision, 'canonical.revision')
        if type(self.body) is not str or type(self.title) is not str or type(self.deleted) is not bool:
            _raise_detached(PublicationGateError('invalid_manifest', 'Invalid canonical source state'))
        if type(self.manual_annotations_rev) is not int or self.manual_annotations_rev < 0:
            _raise_detached(PublicationGateError('invalid_manifest', 'Invalid manual annotations revision'))

    def body_sha256(self) -> str:
        return exact_utf8_sha256(self.body)

    def projection_sha256(self) -> str:
        return exact_utf8_sha256(json.dumps([self.title, self.body, self.deleted], ensure_ascii=False))

    def section_index(self) -> dict[tuple[str, str, int, int], SectionProvenance]:
        index: dict[tuple[str, str, int, int], SectionProvenance] = {}
        for part in extract_sections(self.body):
            item = SectionProvenance(
                anchor=part['anchor'],
                start_line=part['start_line'],
                end_line=part['end_line'],
                content_sha256=part['content_hash'],
            )
            index[item.key()] = item
        return index


def build_source_provenance(
    note: CanonicalSourceState,
    *,
    include_projection_hash: bool = True,
) -> SourceProvenance:
    """Build exact, non-normalized source provenance from a canonical note snapshot."""
    note.validate()
    section_items = tuple(note.section_index().values())
    return SourceProvenance(
        note_id=note.note_id,
        revision=note.revision,
        body_sha256=note.body_sha256(),
        sections=section_items,
        projection_sha256=note.projection_sha256() if include_projection_hash else None,
    )


@dataclass(frozen=True)
class LiveAccessSnapshot:
    """Live caller authorization snapshot; never cached or persisted as a reusable grant."""

    workspace_id: str
    caller_id: str
    role: str
    access_version: int
    readable_note_ids: frozenset[str]
    writable_note_ids: frozenset[str] = frozenset()
    token_id: str | None = None
    token_allowlist: frozenset[str] | None = None
    revoked: bool = False

    def is_valid_structure(self) -> bool:
        try:
            if (type(self.workspace_id) is not str or str(UUID(self.workspace_id)) != self.workspace_id
                    or type(self.caller_id) is not str or str(UUID(self.caller_id)) != self.caller_id):
                return False
            if self.token_id is not None and (type(self.token_id) is not str or str(UUID(self.token_id)) != self.token_id):
                return False
        except (ValueError, TypeError, AttributeError):
            return False
        return (
            type(self.role) is str and self.role in ALLOWED_ROLES
            and type(self.access_version) is int and self.access_version >= 1
            and type(self.readable_note_ids) is frozenset
            and type(self.writable_note_ids) is frozenset
            and (self.token_allowlist is None or type(self.token_allowlist) is frozenset)
            and type(self.revoked) is bool
        )

    def effective_readable_ids(self) -> frozenset[str]:
        if self.revoked or not self.is_valid_structure():
            return frozenset()
        if self.token_allowlist is not None:
            return self.readable_note_ids & self.token_allowlist
        return self.readable_note_ids

    def can_read_all(self, note_ids: Iterable[str]) -> bool:
        required = frozenset(note_ids)
        if not required or self.revoked or not self.is_valid_structure():
            return False
        return required <= self.effective_readable_ids()

    def can_publish(self) -> bool:
        return (
            self.is_valid_structure()
            and not self.revoked
            and self.token_id is None
            and self.role == 'owner'
        )

    def can_write(self, note_id: str) -> bool:
        return (
            self.is_valid_structure()
            and not self.revoked
            and self.token_id is None
            and self.role in ('owner', 'editor')
            and note_id in self.writable_note_ids
            and note_id in self.effective_readable_ids()
        )


LivePolicyProvider = Callable[[], LiveAccessSnapshot]


@dataclass(frozen=True)
class PublishedArtifactRecord:
    """Immutable published artifact state stored separately from canonical notes."""

    manifest: DerivedArtifactManifest
    status: ArtifactStatus
    published_access_version: int
    transitive_sources: tuple[SourceProvenance, ...]
    transitive_dependency_ids: tuple[str, ...]
    invalidated_reason: str | None = None

    @property
    def transitive_source_ids(self) -> frozenset[str]:
        return frozenset(source.note_id for source in self.transitive_sources)


@dataclass(frozen=True)
class ExposedArtifactView:
    """Authorized read/search exposure projection (never a persisted permission)."""

    artifact_id: str
    version: int
    workspace_id: str
    kind: str
    status: str
    generator_version: str
    rule_version: str
    schema_version: str
    payload_markdown: str = field(repr=False)
    payload_sha256: str
    untrusted_data: bool
    interpretation: str
    sources: tuple[SourceProvenance, ...]
    dependencies: tuple[ArtifactDependency, ...]
    citations: tuple[str, ...]
    observed_access_version: int


@dataclass(frozen=True)
class SourcePrecondition:
    """Exact transitive source revision and body hash required before any future apply."""

    note_id: str
    revision: int
    body_sha256: str


@dataclass(frozen=True)
class AdoptionGateConfig:
    """Default-OFF adoption guard. Live execution stays unconditionally disabled (404)."""

    enabled: bool = False
    allow_preview_only: bool = False

    def __post_init__(self) -> None:
        if type(self.enabled) is not bool or type(self.allow_preview_only) is not bool:
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Gate flags must be booleans'))
        if self.enabled:
            _raise_detached(
                AdoptionPolicyError(
                    'adoption_deferred_404',
                    'Live adoption execution remains disabled pending approved sharing/ACL policy',
                    status_code=404,
                )
            )


@dataclass(frozen=True)
class AdoptionProposal:
    """Pure reviewable diff and precondition record; never writes canonical Markdown."""

    workspace_id: str
    derived_artifact_id: str
    derived_artifact_version: int
    derived_payload_sha256: str
    generator_version: str
    rule_version: str
    schema_version: str
    canonical_target_note_id: str
    expected_target_revision: int
    expected_target_body_sha256: str
    expected_manual_annotations_rev: int
    mode: str
    proposed_body_sha256: str
    unified_diff: str = field(repr=False)
    diff_sha256: str
    preserves_bom: bool
    line_ending: str
    ends_with_newline: bool
    source_preconditions: tuple[SourcePrecondition, ...]
    required_access_version: int
    manual_annotations_untouched: bool
    requires_human_confirmation: bool
    automatic_write_allowed: bool
    sharing_policy_gate_pending: bool
    execution_status: str
    proposal_digest: str


@dataclass(frozen=True)
class AdoptionPreconditionResult:
    """Deterministic precondition verification outcome; execution remains blocked by 404."""

    preconditions_satisfied: bool
    execution_allowed: bool
    guard_status_code: int
    guard_reason: str
    proposal_digest: str


def _merge_source_provenance(existing: SourceProvenance, incoming: SourceProvenance) -> SourceProvenance:
    if (existing.revision != incoming.revision
            or existing.body_sha256 != incoming.body_sha256
            or (existing.projection_sha256 is not None
                and incoming.projection_sha256 is not None
                and existing.projection_sha256 != incoming.projection_sha256)):
        _raise_detached(PublicationGateError('hash_mismatch', 'Conflicting provenance across transitive sources'))
    merged_sections: dict[tuple[str, str, int, int], SectionProvenance] = {
        section.key(): section for section in existing.sections
    }
    for section in incoming.sections:
        merged_sections[section.key()] = section
    if len(merged_sections) > MAX_SECTIONS_PER_SOURCE:
        _raise_detached(PublicationGateError('invalid_manifest', 'Merged section provenance exceeds capacity'))
    ordered = tuple(sorted(merged_sections.values(), key=lambda s: (s.start_line, s.end_line, s.anchor, s.content_sha256)))
    return SourceProvenance(
        note_id=existing.note_id,
        revision=existing.revision,
        body_sha256=existing.body_sha256,
        sections=ordered,
        projection_sha256=existing.projection_sha256 or incoming.projection_sha256,
    )


def _detect_line_ending(text: str) -> str:
    has_crlf = '\r\n' in text
    has_lf = '\n' in text.replace('\r\n', '')
    if has_crlf and has_lf:
        return 'mixed'
    if has_crlf:
        return 'crlf'
    if has_lf:
        return 'lf'
    return 'none'


def _compute_adoption_diff(
    target_body: str,
    payload_markdown: str,
    *,
    mode: str,
    target_note_id: str,
    target_revision: int,
) -> tuple[str, str, str, str, bool, str, bool]:
    line_ending = _detect_line_ending(target_body)
    separator_nl = '\r\n' if line_ending == 'crlf' else '\n'
    if mode == 'append':
        if not target_body:
            proposed_body = payload_markdown
        elif target_body.endswith(('\r\n', '\n')):
            proposed_body = target_body + separator_nl + payload_markdown
        else:
            proposed_body = target_body + separator_nl + separator_nl + payload_markdown
    else:
        bom = '\ufeff' if target_body.startswith('\ufeff') and not payload_markdown.startswith('\ufeff') else ''
        proposed_body = bom + payload_markdown

    proposed_body_sha256 = exact_utf8_sha256(proposed_body)
    diff_lines = list(
        difflib.unified_diff(
            target_body.splitlines(keepends=True),
            proposed_body.splitlines(keepends=True),
            fromfile=f'canonical/{target_note_id}@r{target_revision}',
            tofile=f'proposed/{target_note_id}@after-r{target_revision}',
            lineterm='',
        )
    )
    unified_diff = '\n'.join(diff_lines)
    diff_sha256 = exact_utf8_sha256(unified_diff)
    preserves_bom = proposed_body.startswith('\ufeff') == target_body.startswith('\ufeff')
    ends_with_newline = proposed_body.endswith(('\n', '\r\n'))
    return (
        proposed_body,
        proposed_body_sha256,
        unified_diff,
        diff_sha256,
        preserves_bom,
        line_ending,
        ends_with_newline,
    )


def _compute_proposal_digest(
    *,
    workspace_id: str,
    derived_artifact_id: str,
    derived_artifact_version: int,
    derived_payload_sha256: str,
    generator_version: str,
    rule_version: str,
    schema_version: str,
    canonical_target_note_id: str,
    expected_target_revision: int,
    expected_target_body_sha256: str,
    expected_manual_annotations_rev: int,
    mode: str,
    proposed_body_sha256: str,
    diff_sha256: str,
    preserves_bom: bool,
    line_ending: str,
    ends_with_newline: bool,
    required_access_version: int,
    manual_annotations_untouched: bool,
    requires_human_confirmation: bool,
    automatic_write_allowed: bool,
    source_preconditions: tuple[SourcePrecondition, ...],
) -> str:
    digest_material = {
        'workspace_id': workspace_id,
        'derived_artifact_id': derived_artifact_id,
        'derived_artifact_version': derived_artifact_version,
        'derived_payload_sha256': derived_payload_sha256,
        'generator_version': generator_version,
        'rule_version': rule_version,
        'schema_version': schema_version,
        'canonical_target_note_id': canonical_target_note_id,
        'expected_target_revision': expected_target_revision,
        'expected_target_body_sha256': expected_target_body_sha256,
        'expected_manual_annotations_rev': expected_manual_annotations_rev,
        'mode': mode,
        'proposed_body_sha256': proposed_body_sha256,
        'diff_sha256': diff_sha256,
        'preserves_bom': preserves_bom,
        'line_ending': line_ending,
        'ends_with_newline': ends_with_newline,
        'required_access_version': required_access_version,
        'manual_annotations_untouched': manual_annotations_untouched,
        'requires_human_confirmation': requires_human_confirmation,
        'automatic_write_allowed': automatic_write_allowed,
        'source_preconditions': [
            {'note_id': sp.note_id, 'revision': sp.revision, 'body_sha256': sp.body_sha256}
            for sp in sorted(source_preconditions, key=lambda item: item.note_id)
        ],
    }
    return canonical_json_sha256(digest_material)


def _invoke_live_policy(
    live_policy: LivePolicyProvider | None,
    fallback: LiveAccessSnapshot,
    *,
    fail_error_factory: Callable[[], DerivedArtifactError],
    raise_sentinel: bool = False,
) -> LiveAccessSnapshot:
    """Invoke live_policy sanitizing ordinary exceptions without swallowing BaseException."""
    if live_policy is None:
        return fallback
    failed = False
    result: object = None
    try:
        result = live_policy()
    except Exception:
        failed = True
    if failed:
        live_policy = None
        fallback = None  # type: ignore[assignment]
        if raise_sentinel:
            raise _LiveProviderFailure() from None
        _raise_detached(fail_error_factory())
    return result  # type: ignore[return-value]


def _safe_lookup_source(
    live_sources: Mapping[str, CanonicalSourceState],
    note_id: str,
    *,
    fail_error_factory: Callable[[], DerivedArtifactError],
) -> CanonicalSourceState | None:
    """Lookup canonical source while sanitizing ordinary mapping/adapter exceptions."""
    failed = False
    note: object = None
    try:
        note = live_sources.get(note_id)
    except Exception:
        failed = True
    if failed:
        live_sources = None  # type: ignore[assignment]
        note_id = ''
        _raise_detached(fail_error_factory())
    return note if type(note) is CanonicalSourceState else None


def _verify_live_access_barrier(
    access: LiveAccessSnapshot,
    *,
    expected_access_version: int,
    workspace_id: str,
    live_policy: LivePolicyProvider | None = None,
    propagate_provider_failure: bool = False,
) -> LiveAccessSnapshot:
    current = _invoke_live_policy(
        live_policy,
        access,
        fail_error_factory=ArtifactUnavailableError,
        raise_sentinel=propagate_provider_failure,
    )
    if (type(current) is not LiveAccessSnapshot
            or not current.is_valid_structure()
            or current.revoked
            or type(expected_access_version) is not int
            or expected_access_version < 1
            or current.access_version != expected_access_version
            or current.workspace_id != workspace_id):
        _raise_detached(ArtifactUnavailableError())
    return current


def _verify_live_source_against_canonical(
    source: SourceProvenance,
    *,
    workspace_id: str,
    live_sources: Mapping[str, CanonicalSourceState],
    readable_ids: frozenset[str],
    fail_with_unavailable: bool,
) -> CanonicalSourceState:
    # Authorization precedes existence, revision, and hash checks to prevent
    # hidden-source metadata oracles.
    if source.note_id not in readable_ids:
        if fail_with_unavailable:
            _raise_detached(ArtifactUnavailableError())
        _raise_detached(PublicationGateError('access_denied', 'Source is outside live permitted scope', status_code=403))

    note = _safe_lookup_source(
        live_sources,
        source.note_id,
        fail_error_factory=(
            ArtifactUnavailableError
            if fail_with_unavailable
            else (lambda: PublicationGateError('stale_source', 'Canonical source lookup failed', status_code=409))
        ),
    )
    if note is None:
        if fail_with_unavailable:
            _raise_detached(ArtifactUnavailableError())
        _raise_detached(PublicationGateError('stale_source', 'Canonical source is missing', status_code=409))

    if fail_with_unavailable:
        failed = False
        try:
            note.validate()
            valid_workspace = note.workspace_id == workspace_id
            valid_revision = not note.deleted and note.revision == source.revision
            valid_body = note.body_sha256() == source.body_sha256
            valid_proj = source.projection_sha256 is None or note.projection_sha256() == source.projection_sha256
            live_sections = note.section_index()
            valid_sections = all(section.key() in live_sections for section in source.sections)
        except Exception:
            failed = True
        if failed or not (valid_workspace and valid_revision and valid_body and valid_proj and valid_sections):
            note = None
            _raise_detached(ArtifactUnavailableError())
        return note

    note.validate()
    if note.workspace_id != workspace_id:
        _raise_detached(PublicationGateError('access_denied', 'Cross-workspace source is forbidden', status_code=403))
    if note.deleted or note.revision != source.revision:
        _raise_detached(PublicationGateError('stale_source', 'Source revision is stale or deleted', status_code=409))
    if note.body_sha256() != source.body_sha256:
        _raise_detached(PublicationGateError('hash_mismatch', 'Source body SHA-256 does not match live canonical UTF-8 bytes', status_code=409))
    if source.projection_sha256 is not None and note.projection_sha256() != source.projection_sha256:
        _raise_detached(PublicationGateError('hash_mismatch', 'Source projection SHA-256 does not match live canonical note', status_code=409))

    live_sections = note.section_index()
    for section in source.sections:
        if section.key() not in live_sections:
            _raise_detached(PublicationGateError('hash_mismatch', 'Section hash/line provenance does not match live canonical body', status_code=409))
    return note


class DerivedArtifactGate:
    """Pure in-memory publication, invalidation, live-exposure, and preview-contract gate.

    Stores derived manifests separately from canonical notes and manual
    annotations. Never mutates canonical sources or executes live adoption.
    """

    def __init__(self) -> None:
        self._heads: dict[str, PublishedArtifactRecord] = {}
        self._versions: dict[tuple[str, int], PublishedArtifactRecord] = {}

    def get_record_for_audit(self, artifact_id: str) -> PublishedArtifactRecord | None:
        """Internal inspection helper for deterministic state/invalidation tests."""
        return self._heads.get(artifact_id)

    def _walk_dependency_closure(
        self,
        *,
        root_artifact_id: str,
        workspace_id: str,
        dependencies: tuple[ArtifactDependency, ...],
        live_sources: Mapping[str, CanonicalSourceState],
        readable_ids: frozenset[str],
        fail_with_unavailable: bool,
    ) -> tuple[dict[str, SourceProvenance], set[str], set[tuple[str, int]]]:
        merged_sources: dict[str, SourceProvenance] = {}
        dep_ids: set[str] = set()
        visited_nodes: set[tuple[str, int]] = set()
        memo_height: dict[tuple[str, int], int] = {}

        def visit(dep: ArtifactDependency, path: tuple[str, ...]) -> int:
            if dep.artifact_id in path:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('dependency_cycle', 'Transitive artifact dependency cycle detected', status_code=409))
            if len(path) >= MAX_DEPTH:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('invalid_dependency', 'Artifact dependency depth exceeds maximum', status_code=400))

            head = self._heads.get(dep.artifact_id)
            if head is None or head.manifest.workspace_id != workspace_id:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('invalid_dependency', 'Referenced dependency is unavailable in workspace', status_code=409))
            if head.status != ArtifactStatus.CURRENT or head.manifest.version != dep.version:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('invalid_dependency', 'Referenced dependency is stale or invalidated', status_code=409))

            node_key = (dep.artifact_id, dep.version)
            if node_key in memo_height:
                # Re-check cycle safety against the active path even on diamond reuse.
                if root_artifact_id in head.transitive_dependency_ids or any(p in head.transitive_dependency_ids for p in path):
                    if fail_with_unavailable:
                        _raise_detached(ArtifactUnavailableError())
                    _raise_detached(PublicationGateError('dependency_cycle', 'Transitive artifact dependency cycle detected', status_code=409))
                if len(path) + memo_height[node_key] > MAX_DEPTH:
                    if fail_with_unavailable:
                        _raise_detached(ArtifactUnavailableError())
                    _raise_detached(PublicationGateError('invalid_dependency', 'Artifact dependency depth exceeds maximum', status_code=400))
                return memo_height[node_key]

            if len(visited_nodes) + 1 >= MAX_NODES:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('invalid_dependency', 'Artifact dependency closure exceeds node budget', status_code=400))

            # Verify every source carried by the dependency against live permissions and canonical state.
            for src in head.manifest.sources:
                _verify_live_source_against_canonical(
                    src,
                    workspace_id=workspace_id,
                    live_sources=live_sources,
                    readable_ids=readable_ids,
                    fail_with_unavailable=fail_with_unavailable,
                )
                if src.note_id in merged_sources:
                    merged_sources[src.note_id] = _merge_source_provenance(merged_sources[src.note_id], src)
                else:
                    merged_sources[src.note_id] = src

            visited_nodes.add(node_key)
            dep_ids.add(dep.artifact_id)
            height = 1
            for child_dep in head.manifest.dependencies:
                child_height = visit(child_dep, path + (dep.artifact_id,))
                height = max(height, 1 + child_height)

            if len(path) + height > MAX_DEPTH:
                if fail_with_unavailable:
                    _raise_detached(ArtifactUnavailableError())
                _raise_detached(PublicationGateError('invalid_dependency', 'Artifact dependency depth exceeds maximum', status_code=400))

            memo_height[node_key] = height
            return height

        for dependency in dependencies:
            visit(dependency, (root_artifact_id,))

        return merged_sources, dep_ids, visited_nodes

    def publish(
        self,
        manifest: DerivedArtifactManifest,
        *,
        expected_version: int,
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        live_policy: LivePolicyProvider | None = None,
    ) -> PublishedArtifactRecord:
        """Gate and publish a derived artifact manifest with full transitive proof."""
        if type(manifest) is not DerivedArtifactManifest:
            _raise_detached(PublicationGateError('invalid_manifest', 'Manifest must be a DerivedArtifactManifest'))
        manifest.validate_structure()

        if type(expected_version) is not int or expected_version < 0:
            _raise_detached(PublicationGateError('version_conflict', 'expected_version must be a non-negative integer', status_code=409))

        # Pre-check live authorization and access_version before inspecting server state.
        current_access = _invoke_live_policy(
            live_policy,
            access,
            fail_error_factory=lambda: PublicationGateError(
                'access_denied',
                'Live owner authorization and matching access_version required',
                status_code=403,
            ),
        )
        if (type(current_access) is not LiveAccessSnapshot
                or not current_access.can_publish()
                or type(expected_access_version) is not int
                or expected_access_version < 1
                or current_access.access_version != expected_access_version
                or current_access.workspace_id != manifest.workspace_id):
            _raise_detached(PublicationGateError('access_denied', 'Live owner authorization and matching access_version required', status_code=403))

        existing_head = self._heads.get(manifest.artifact_id)
        if existing_head is None:
            if expected_version != 0 or manifest.version != 1:
                _raise_detached(PublicationGateError('version_conflict', 'New artifact requires expected_version=0 and version=1', status_code=409))
        else:
            if existing_head.manifest.workspace_id != manifest.workspace_id:
                _raise_detached(PublicationGateError('access_denied', 'Artifact belongs to another workspace', status_code=403))
            if expected_version != existing_head.manifest.version or manifest.version != existing_head.manifest.version + 1:
                _raise_detached(PublicationGateError('version_conflict', 'Artifact version conflict; reload current head', status_code=409))

        readable_ids = current_access.effective_readable_ids()

        # Verify direct sources first.
        all_sources: dict[str, SourceProvenance] = {}
        for source in manifest.sources:
            _verify_live_source_against_canonical(
                source,
                workspace_id=manifest.workspace_id,
                live_sources=live_sources,
                readable_ids=readable_ids,
                fail_with_unavailable=False,
            )
            all_sources[source.note_id] = source

        # Walk and verify every transitive dependency and inherited source.
        dep_sources, dep_ids, _ = self._walk_dependency_closure(
            root_artifact_id=manifest.artifact_id,
            workspace_id=manifest.workspace_id,
            dependencies=manifest.dependencies,
            live_sources=live_sources,
            readable_ids=readable_ids,
            fail_with_unavailable=False,
        )
        for nid, dep_src in dep_sources.items():
            if nid in all_sources:
                all_sources[nid] = _merge_source_provenance(all_sources[nid], dep_src)
            else:
                all_sources[nid] = dep_src

        if not all_sources or len(all_sources) > MAX_SOURCES:
            _raise_detached(PublicationGateError('invalid_manifest', 'Transitive source closure must be non-empty and bounded'))

        # Final live policy barrier before committing to the derived store.
        final_access = _invoke_live_policy(
            live_policy,
            current_access,
            fail_error_factory=lambda: PublicationGateError(
                'access_denied',
                'Live policy changed before publication commit',
                status_code=409,
            ),
        )
        if (type(final_access) is not LiveAccessSnapshot
                or not final_access.can_publish()
                or final_access.access_version != expected_access_version
                or final_access.workspace_id != manifest.workspace_id
                or not final_access.can_read_all(all_sources.keys())):
            _raise_detached(PublicationGateError('access_denied', 'Live policy changed before publication commit', status_code=409))

        ordered_sources = tuple(all_sources[nid] for nid in sorted(all_sources))
        record = PublishedArtifactRecord(
            manifest=manifest,
            status=ArtifactStatus.CURRENT,
            published_access_version=final_access.access_version,
            transitive_sources=ordered_sources,
            transitive_dependency_ids=tuple(sorted(dep_ids)),
            invalidated_reason=None,
        )
        self._versions[(manifest.artifact_id, manifest.version)] = record
        self._heads[manifest.artifact_id] = record

        # Updating an existing artifact deterministically invalidates downstream dependents.
        if existing_head is not None:
            self.invalidate_on_dependency_change(
                manifest.artifact_id,
                workspace_id=manifest.workspace_id,
                new_version=manifest.version,
            )

        return record

    def invalidate_on_source_change(
        self,
        note_id: str,
        *,
        workspace_id: str | None = None,
        deleted: bool = False,
    ) -> tuple[str, ...]:
        """Deterministically mark every artifact depending on `note_id` (directly or transitively) invalidated."""
        _validate_uuid(note_id, 'note_id')
        if workspace_id is not None:
            _validate_uuid(workspace_id, 'workspace_id')
        reason = 'source_deleted' if deleted else 'source_revision_changed'

        affected: set[str] = set()
        for aid, record in self._heads.items():
            if workspace_id is not None and record.manifest.workspace_id != workspace_id:
                continue
            if note_id in record.transitive_source_ids:
                affected.add(aid)

        # Propagate through reverse dependency edges defensively even if a transitive source list was partial.
        affected = self._expand_reverse_dependents(affected, workspace_id=workspace_id)
        for aid in sorted(affected):
            rec = self._heads[aid]
            self._heads[aid] = PublishedArtifactRecord(
                manifest=rec.manifest,
                status=ArtifactStatus.INVALIDATED,
                published_access_version=rec.published_access_version,
                transitive_sources=rec.transitive_sources,
                transitive_dependency_ids=rec.transitive_dependency_ids,
                invalidated_reason=reason,
            )
        return tuple(sorted(affected))

    def invalidate_on_dependency_change(
        self,
        upstream_artifact_id: str,
        *,
        workspace_id: str | None = None,
        new_version: int | None = None,
    ) -> tuple[str, ...]:
        """Deterministically invalidate all direct and multi-hop downstream dependents of an upstream artifact."""
        _validate_uuid(upstream_artifact_id, 'upstream_artifact_id')
        if workspace_id is not None:
            _validate_uuid(workspace_id, 'workspace_id')

        direct: set[str] = set()
        for aid, record in self._heads.items():
            if aid == upstream_artifact_id:
                continue
            if workspace_id is not None and record.manifest.workspace_id != workspace_id:
                continue
            for dep in record.manifest.dependencies:
                if dep.artifact_id == upstream_artifact_id and (new_version is None or dep.version != new_version):
                    direct.add(aid)

        affected = self._expand_reverse_dependents(direct, workspace_id=workspace_id)
        for aid in sorted(affected):
            rec = self._heads[aid]
            self._heads[aid] = PublishedArtifactRecord(
                manifest=rec.manifest,
                status=ArtifactStatus.INVALIDATED,
                published_access_version=rec.published_access_version,
                transitive_sources=rec.transitive_sources,
                transitive_dependency_ids=rec.transitive_dependency_ids,
                invalidated_reason='dependency_updated',
            )
        return tuple(sorted(affected))

    def _expand_reverse_dependents(
        self,
        seeds: set[str],
        *,
        workspace_id: str | None = None,
    ) -> set[str]:
        affected = set(seeds)
        frontier = list(seeds)
        while frontier:
            current_id = frontier.pop()
            for aid, record in self._heads.items():
                if aid in affected:
                    continue
                if workspace_id is not None and record.manifest.workspace_id != workspace_id:
                    continue
                if any(dep.artifact_id == current_id for dep in record.manifest.dependencies):
                    affected.add(aid)
                    frontier.append(aid)
        return affected

    def _authorize_and_resolve(
        self,
        artifact_id: str,
        *,
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        live_policy: LivePolicyProvider | None = None,
        propagate_provider_failure: bool = False,
    ) -> tuple[PublishedArtifactRecord, tuple[SourceProvenance, ...], LiveAccessSnapshot]:
        try:
            _validate_uuid(artifact_id, 'artifact_id')
        except DerivedArtifactError:
            _raise_detached(ArtifactUnavailableError())

        record = self._heads.get(artifact_id)
        if record is None or record.status != ArtifactStatus.CURRENT:
            _raise_detached(ArtifactUnavailableError())

        current_access = _verify_live_access_barrier(
            access,
            expected_access_version=expected_access_version,
            workspace_id=record.manifest.workspace_id,
            live_policy=live_policy,
            propagate_provider_failure=propagate_provider_failure,
        )
        readable_ids = current_access.effective_readable_ids()

        # Verify direct sources + full transitive dependency closure against live state and permissions.
        resolved_sources: dict[str, SourceProvenance] = {}
        for src in record.manifest.sources:
            _verify_live_source_against_canonical(
                src,
                workspace_id=record.manifest.workspace_id,
                live_sources=live_sources,
                readable_ids=readable_ids,
                fail_with_unavailable=True,
            )
            resolved_sources[src.note_id] = src

        dep_sources, _, _ = self._walk_dependency_closure(
            root_artifact_id=record.manifest.artifact_id,
            workspace_id=record.manifest.workspace_id,
            dependencies=record.manifest.dependencies,
            live_sources=live_sources,
            readable_ids=readable_ids,
            fail_with_unavailable=True,
        )
        for nid, dep_src in dep_sources.items():
            if nid in resolved_sources:
                try:
                    resolved_sources[nid] = _merge_source_provenance(resolved_sources[nid], dep_src)
                except DerivedArtifactError:
                    _raise_detached(ArtifactUnavailableError())
            else:
                resolved_sources[nid] = dep_src

        if not resolved_sources:
            _raise_detached(ArtifactUnavailableError())

        # Final live exposure barrier: re-check access_version, non-revocation, and full source intersection.
        final_access = _verify_live_access_barrier(
            current_access,
            expected_access_version=expected_access_version,
            workspace_id=record.manifest.workspace_id,
            live_policy=live_policy,
            propagate_provider_failure=propagate_provider_failure,
        )
        if not final_access.can_read_all(resolved_sources.keys()):
            _raise_detached(ArtifactUnavailableError())

        ordered_sources = tuple(resolved_sources[nid] for nid in sorted(resolved_sources))
        return record, ordered_sources, final_access

    def _to_exposed_view(
        self,
        record: PublishedArtifactRecord,
        ordered_sources: tuple[SourceProvenance, ...],
        observed_access_version: int,
    ) -> ExposedArtifactView:
        citations = tuple(
            section.citation_id(src.note_id, src.revision)
            for src in ordered_sources
            for section in src.sections
        )
        return ExposedArtifactView(
            artifact_id=record.manifest.artifact_id,
            version=record.manifest.version,
            workspace_id=record.manifest.workspace_id,
            kind=record.manifest.kind,
            status=ArtifactStatus.CURRENT.value,
            generator_version=record.manifest.generator_version,
            rule_version=record.manifest.rule_version,
            schema_version=record.manifest.schema_version,
            payload_markdown=record.manifest.payload_markdown,
            payload_sha256=record.manifest.payload_sha256,
            untrusted_data=True,
            interpretation=record.manifest.interpretation,
            sources=ordered_sources,
            dependencies=record.manifest.dependencies,
            citations=citations,
            observed_access_version=observed_access_version,
        )

    def read_artifact(
        self,
        artifact_id: str,
        *,
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        live_policy: LivePolicyProvider | None = None,
    ) -> ExposedArtifactView:
        """Read a single derived artifact only if live policy and every transitive source permit."""
        record, ordered_sources, final_access = self._authorize_and_resolve(
            artifact_id,
            live_sources=live_sources,
            access=access,
            expected_access_version=expected_access_version,
            live_policy=live_policy,
        )
        return self._to_exposed_view(record, ordered_sources, final_access.access_version)

    def search_artifacts(
        self,
        query: str,
        *,
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        live_policy: LivePolicyProvider | None = None,
    ) -> tuple[ExposedArtifactView, ...]:
        """Authorize full transitive closures BEFORE scoring, ranking, or returning results."""
        if type(query) is not str or len(query) > MAX_QUERY_LENGTH:
            _raise_detached(PublicationGateError('invalid_manifest', 'Search query must be a bounded string'))

        initial_access = _verify_live_access_barrier(
            access,
            expected_access_version=expected_access_version,
            workspace_id=access.workspace_id if type(access) is LiveAccessSnapshot else '',
            live_policy=live_policy,
        )
        needle = query.casefold()
        scored: list[tuple[int, ExposedArtifactView]] = []
        provider_failed = False
        for artifact_id in sorted(self._heads):
            rec = self._heads[artifact_id]
            if rec.manifest.workspace_id != initial_access.workspace_id:
                continue
            try:
                resolved_rec, ordered_sources, resolved_access = self._authorize_and_resolve(
                    artifact_id,
                    live_sources=live_sources,
                    access=initial_access,
                    expected_access_version=expected_access_version,
                    live_policy=live_policy,
                    propagate_provider_failure=True,
                )
            except _LiveProviderFailure:
                provider_failed = True
                break
            except ArtifactUnavailableError:
                continue
            score = resolved_rec.manifest.payload_markdown.casefold().count(needle) if needle else 1
            if score > 0:
                scored.append((score, self._to_exposed_view(resolved_rec, ordered_sources, resolved_access.access_version)))
        if provider_failed:
            _raise_detached(ArtifactUnavailableError())

        # Final barrier after assembling results: hidden/revoked changes never expose buffered hits.
        final_access = _verify_live_access_barrier(
            initial_access,
            expected_access_version=expected_access_version,
            workspace_id=initial_access.workspace_id,
            live_policy=live_policy,
        )
        for _, view in scored:
            if not final_access.can_read_all(src.note_id for src in view.sources):
                _raise_detached(ArtifactUnavailableError())
        scored.sort(key=lambda item: (-item[0], item[1].artifact_id))
        return tuple(view for _, view in scored[:MAX_SEARCH_RESULTS])

    def propose_adoption(
        self,
        artifact_id: str,
        *,
        target_note_id: str,
        expected_target_revision: int,
        expected_target_body_sha256: str,
        mode: str = 'append',
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        live_policy: LivePolicyProvider | None = None,
        gate_config: AdoptionGateConfig | None = None,
        auto_apply: bool = False,
        require_human_confirmation: bool = True,
        modify_manual_annotations: bool = False,
    ) -> AdoptionProposal:
        """Pure reviewable adoption-diff proposal contract; default-OFF behind adoption-404 guard.

        Never writes canonical Markdown or manual annotations. Even when an
        isolated test explicitly enables `allow_preview_only=True`, automatic
        canonical writes and manual-annotation mutation remain unconditionally
        rejected and execution stays deferred behind 404.
        """
        config = AdoptionGateConfig() if gate_config is None else gate_config
        if type(config) is not AdoptionGateConfig:
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Invalid adoption gate configuration'))

        # Default-OFF unconditional adoption-404 guard: no body/source/diff exposure.
        if not config.allow_preview_only:
            _raise_detached(AdoptionUnavailableError())

        if type(auto_apply) is not bool or auto_apply:
            _raise_detached(AdoptionPolicyError('automatic_write_forbidden', 'Automatic canonical writes are strictly forbidden'))
        if type(require_human_confirmation) is not bool or not require_human_confirmation:
            _raise_detached(AdoptionPolicyError('human_confirmation_required', 'Explicit human confirmation is required'))
        if type(modify_manual_annotations) is not bool or modify_manual_annotations:
            _raise_detached(AdoptionPolicyError('manual_annotations_protected', 'Derived adoption cannot modify manual annotations'))
        if type(mode) is not str or mode not in ALLOWED_ADOPTION_MODES:
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Unsupported adoption preview mode'))
        try:
            _validate_uuid(target_note_id, 'target_note_id')
            _validate_positive_int(expected_target_revision, 'expected_target_revision')
            _validate_sha256(expected_target_body_sha256, 'expected_target_body_sha256')
        except DerivedArtifactError:
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Invalid adoption target precondition'))

        # Full live intersection-permission exposure gate on the derived artifact first.
        record, ordered_sources, current_access = self._authorize_and_resolve(
            artifact_id,
            live_sources=live_sources,
            access=access,
            expected_access_version=expected_access_version,
            live_policy=live_policy,
        )

        # Target write permission and exact canonical precondition checks.
        if not current_access.can_write(target_note_id):
            _raise_detached(AdoptionPolicyError('write_denied', 'Live write permission on target note is required', status_code=403))

        target = _safe_lookup_source(live_sources, target_note_id, fail_error_factory=ArtifactUnavailableError)
        if target is None or target.workspace_id != record.manifest.workspace_id or target.deleted:
            _raise_detached(ArtifactUnavailableError())
        try:
            target.validate()
            target_body_sha = target.body_sha256()
        except Exception:
            _raise_detached(ArtifactUnavailableError())
            raise  # pragma: no cover

        if target.revision != expected_target_revision or target_body_sha != expected_target_body_sha256:
            _raise_detached(AdoptionPolicyError('precondition_stale', 'Target canonical revision or body hash changed', status_code=409))

        (
            _proposed_body,
            proposed_body_sha256,
            unified_diff,
            diff_sha256,
            preserves_bom,
            line_ending,
            ends_with_newline,
        ) = _compute_adoption_diff(
            target.body,
            record.manifest.payload_markdown,
            mode=mode,
            target_note_id=target.note_id,
            target_revision=target.revision,
        )

        source_preconditions = tuple(
            SourcePrecondition(
                note_id=src.note_id,
                revision=src.revision,
                body_sha256=src.body_sha256,
            )
            for src in ordered_sources
        )

        # Final live barrier before returning the preview proposal.
        final_access = _verify_live_access_barrier(
            current_access,
            expected_access_version=expected_access_version,
            workspace_id=record.manifest.workspace_id,
            live_policy=live_policy,
        )
        if not final_access.can_write(target_note_id) or not final_access.can_read_all(src.note_id for src in ordered_sources):
            _raise_detached(ArtifactUnavailableError())

        proposal_digest = _compute_proposal_digest(
            workspace_id=record.manifest.workspace_id,
            derived_artifact_id=record.manifest.artifact_id,
            derived_artifact_version=record.manifest.version,
            derived_payload_sha256=record.manifest.payload_sha256,
            generator_version=record.manifest.generator_version,
            rule_version=record.manifest.rule_version,
            schema_version=record.manifest.schema_version,
            canonical_target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target_body_sha,
            expected_manual_annotations_rev=target.manual_annotations_rev,
            mode=mode,
            proposed_body_sha256=proposed_body_sha256,
            diff_sha256=diff_sha256,
            preserves_bom=preserves_bom,
            line_ending=line_ending,
            ends_with_newline=ends_with_newline,
            required_access_version=final_access.access_version,
            manual_annotations_untouched=True,
            requires_human_confirmation=True,
            automatic_write_allowed=False,
            source_preconditions=source_preconditions,
        )

        return AdoptionProposal(
            workspace_id=record.manifest.workspace_id,
            derived_artifact_id=record.manifest.artifact_id,
            derived_artifact_version=record.manifest.version,
            derived_payload_sha256=record.manifest.payload_sha256,
            generator_version=record.manifest.generator_version,
            rule_version=record.manifest.rule_version,
            schema_version=record.manifest.schema_version,
            canonical_target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target_body_sha,
            expected_manual_annotations_rev=target.manual_annotations_rev,
            mode=mode,
            proposed_body_sha256=proposed_body_sha256,
            unified_diff=unified_diff,
            diff_sha256=diff_sha256,
            preserves_bom=preserves_bom,
            line_ending=line_ending,
            ends_with_newline=ends_with_newline,
            source_preconditions=source_preconditions,
            required_access_version=final_access.access_version,
            manual_annotations_untouched=True,
            requires_human_confirmation=True,
            automatic_write_allowed=False,
            sharing_policy_gate_pending=True,
            execution_status='deferred_404',
            proposal_digest=proposal_digest,
        )

    def _collect_authoritative_sources(
        self,
        record: PublishedArtifactRecord,
    ) -> tuple[dict[str, SourceProvenance], set[tuple[str, int]]]:
        """Collect the full authoritative transitive source and dependency closure from the immutable registry."""
        collected: dict[str, SourceProvenance] = {}
        for src in record.transitive_sources:
            collected[src.note_id] = src
        for src in record.manifest.sources:
            if src.note_id in collected:
                collected[src.note_id] = _merge_source_provenance(collected[src.note_id], src)
            else:
                collected[src.note_id] = src

        visited: set[tuple[str, int]] = set()
        stack: list[tuple[ArtifactDependency, tuple[str, ...]]] = [
            (dep, (record.manifest.artifact_id,)) for dep in record.manifest.dependencies
        ]
        while stack:
            dep, path = stack.pop()
            if dep.artifact_id in path or len(path) >= MAX_DEPTH:
                _raise_detached(ArtifactUnavailableError())
            node_key = (dep.artifact_id, dep.version)
            if node_key in visited:
                continue
            dep_record = self._versions.get(node_key)
            dep_head = self._heads.get(dep.artifact_id)
            if (dep_record is None or dep_head is None
                    or dep_record.manifest.workspace_id != record.manifest.workspace_id):
                _raise_detached(ArtifactUnavailableError())
            visited.add(node_key)
            for src in dep_record.manifest.sources:
                if src.note_id in collected:
                    collected[src.note_id] = _merge_source_provenance(collected[src.note_id], src)
                else:
                    collected[src.note_id] = src
            for child in dep_record.manifest.dependencies:
                stack.append((child, path + (dep.artifact_id,)))
        if not collected:
            _raise_detached(ArtifactUnavailableError())
        return collected, visited

    def verify_adoption_preconditions(
        self,
        proposal: AdoptionProposal,
        *,
        live_sources: Mapping[str, CanonicalSourceState],
        access: LiveAccessSnapshot,
        expected_access_version: int,
        human_confirmed: bool,
        confirmed_proposal_digest: str,
        live_policy: LivePolicyProvider | None = None,
        auto_apply: bool = False,
        check_only: bool = False,
    ) -> AdoptionPreconditionResult:
        """Verify human confirmation, recomputed digest, and authoritative closure; never writes canonical Markdown.

        Recomputes diff/proposal digests directly from actual fields and verifies
        against the authoritative artifact manifest and full transitive source
        closure in this gate. When `check_only=False` (default), enforces the
        unconditional 404 deferral guard even after all preconditions pass.
        """
        if type(proposal) is not AdoptionProposal:
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Invalid adoption proposal'))
        if (type(auto_apply) is not bool or auto_apply
                or type(proposal.requires_human_confirmation) is not bool
                or not proposal.requires_human_confirmation
                or type(proposal.automatic_write_allowed) is not bool
                or proposal.automatic_write_allowed):
            _raise_detached(AdoptionPolicyError('automatic_write_forbidden', 'Automatic canonical writes are strictly forbidden'))
        if type(proposal.manual_annotations_untouched) is not bool or not proposal.manual_annotations_untouched:
            _raise_detached(AdoptionPolicyError('manual_annotations_protected', 'Derived adoption cannot modify manual annotations'))
        if type(human_confirmed) is not bool or not human_confirmed:
            _raise_detached(AdoptionPolicyError('human_confirmation_required', 'Explicit human confirmation is required'))
        if (type(proposal.mode) is not str or proposal.mode not in ALLOWED_ADOPTION_MODES
                or type(proposal.unified_diff) is not str
                or type(proposal.preserves_bom) is not bool
                or type(proposal.line_ending) is not str
                or type(proposal.ends_with_newline) is not bool
                or type(proposal.source_preconditions) is not tuple
                or not proposal.source_preconditions
                or len(proposal.source_preconditions) > MAX_SOURCES
                or type(proposal.expected_manual_annotations_rev) is not int
                or proposal.expected_manual_annotations_rev < 0):
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Invalid adoption proposal fields'))
        try:
            _validate_uuid(proposal.workspace_id, 'proposal.workspace_id')
            _validate_uuid(proposal.derived_artifact_id, 'proposal.derived_artifact_id')
            _validate_positive_int(proposal.derived_artifact_version, 'proposal.derived_artifact_version')
            _validate_sha256(proposal.derived_payload_sha256, 'proposal.derived_payload_sha256')
            _validate_version_token(proposal.generator_version, 'proposal.generator_version')
            _validate_version_token(proposal.rule_version, 'proposal.rule_version')
            _validate_version_token(proposal.schema_version, 'proposal.schema_version')
            _validate_uuid(proposal.canonical_target_note_id, 'proposal.canonical_target_note_id')
            _validate_positive_int(proposal.expected_target_revision, 'proposal.expected_target_revision')
            _validate_sha256(proposal.expected_target_body_sha256, 'proposal.expected_target_body_sha256')
            _validate_sha256(proposal.proposed_body_sha256, 'proposal.proposed_body_sha256')
            _validate_sha256(proposal.diff_sha256, 'proposal.diff_sha256')
            _validate_positive_int(proposal.required_access_version, 'proposal.required_access_version')
            _validate_sha256(proposal.proposal_digest, 'proposal.proposal_digest')
            _validate_sha256(confirmed_proposal_digest, 'confirmed_proposal_digest')
            seen_sp: set[str] = set()
            for sp in proposal.source_preconditions:
                if type(sp) is not SourcePrecondition:
                    raise ValueError('bad source precondition')
                _validate_uuid(sp.note_id, 'source_precondition.note_id')
                _validate_positive_int(sp.revision, 'source_precondition.revision')
                _validate_sha256(sp.body_sha256, 'source_precondition.body_sha256')
                if sp.note_id in seen_sp:
                    raise ValueError('duplicate source precondition')
                seen_sp.add(sp.note_id)
        except (DerivedArtifactError, ValueError):
            _raise_detached(AdoptionPolicyError('invalid_adoption_request', 'Invalid adoption proposal fields'))

        # Recompute diff hash and proposal digest directly from the supplied proposal fields
        # before trusting any caller-supplied digest string.
        if exact_utf8_sha256(proposal.unified_diff) != proposal.diff_sha256:
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Proposal diff hash does not match unified diff', status_code=409))

        recomputed_supplied_digest = _compute_proposal_digest(
            workspace_id=proposal.workspace_id,
            derived_artifact_id=proposal.derived_artifact_id,
            derived_artifact_version=proposal.derived_artifact_version,
            derived_payload_sha256=proposal.derived_payload_sha256,
            generator_version=proposal.generator_version,
            rule_version=proposal.rule_version,
            schema_version=proposal.schema_version,
            canonical_target_note_id=proposal.canonical_target_note_id,
            expected_target_revision=proposal.expected_target_revision,
            expected_target_body_sha256=proposal.expected_target_body_sha256,
            expected_manual_annotations_rev=proposal.expected_manual_annotations_rev,
            mode=proposal.mode,
            proposed_body_sha256=proposal.proposed_body_sha256,
            diff_sha256=proposal.diff_sha256,
            preserves_bom=proposal.preserves_bom,
            line_ending=proposal.line_ending,
            ends_with_newline=proposal.ends_with_newline,
            required_access_version=proposal.required_access_version,
            manual_annotations_untouched=proposal.manual_annotations_untouched,
            requires_human_confirmation=proposal.requires_human_confirmation,
            automatic_write_allowed=proposal.automatic_write_allowed,
            source_preconditions=proposal.source_preconditions,
        )
        if recomputed_supplied_digest != proposal.proposal_digest or recomputed_supplied_digest != confirmed_proposal_digest:
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Confirmation digest does not match reviewed proposal', status_code=409))

        current_access = _verify_live_access_barrier(
            access,
            expected_access_version=expected_access_version,
            workspace_id=proposal.workspace_id,
            live_policy=live_policy,
        )
        if current_access.access_version != proposal.required_access_version:
            _raise_detached(ArtifactUnavailableError())
        if not current_access.can_write(proposal.canonical_target_note_id):
            _raise_detached(AdoptionPolicyError('write_denied', 'Live write permission on target note is required', status_code=403))

        # Resolve the authoritative artifact record and full transitive source closure from the
        # registry so a caller can never drop a revoked, hidden, or stale source precondition.
        record = self._versions.get((proposal.derived_artifact_id, proposal.derived_artifact_version))
        head = self._heads.get(proposal.derived_artifact_id)
        if (record is None or head is None
                or record.manifest.workspace_id != proposal.workspace_id
                or head.manifest.workspace_id != proposal.workspace_id):
            _raise_detached(ArtifactUnavailableError())

        authoritative_sources_map, authoritative_deps = self._collect_authoritative_sources(record)
        authoritative_sources = tuple(authoritative_sources_map[nid] for nid in sorted(authoritative_sources_map))

        # Check live readability across EVERY authoritative transitive source FIRST to prevent
        # hidden-source existence, staleness, or digest oracles.
        readable_ids = current_access.effective_readable_ids()
        for auth_src in authoritative_sources:
            if auth_src.note_id not in readable_ids:
                _raise_detached(ArtifactUnavailableError())

        # Check artifact head liveness and full transitive dependency head liveness.
        if head.manifest.version != proposal.derived_artifact_version or head.status != ArtifactStatus.CURRENT:
            _raise_detached(AdoptionPolicyError('precondition_stale', 'Derived artifact version is stale or invalidated; renewed preview required', status_code=409))
        for dep_id, dep_version in authoritative_deps:
            dep_head = self._heads.get(dep_id)
            if dep_head is None or dep_head.status != ArtifactStatus.CURRENT or dep_head.manifest.version != dep_version:
                _raise_detached(AdoptionPolicyError('precondition_stale', 'Artifact dependency changed; renewed preview required', status_code=409))

        # Verify manifest identity matches the authoritative published artifact.
        if (record.manifest.payload_sha256 != proposal.derived_payload_sha256
                or record.manifest.generator_version != proposal.generator_version
                or record.manifest.rule_version != proposal.rule_version
                or record.manifest.schema_version != proposal.schema_version):
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Proposal does not match authoritative artifact manifest', status_code=409))

        # Re-verify every authoritative transitive source against live canonical state.
        for auth_src in authoritative_sources:
            src_note = _safe_lookup_source(live_sources, auth_src.note_id, fail_error_factory=ArtifactUnavailableError)
            if src_note is None or src_note.workspace_id != proposal.workspace_id or src_note.deleted:
                _raise_detached(ArtifactUnavailableError())
            try:
                src_note.validate()
                src_body_sha = src_note.body_sha256()
                src_proj_sha = src_note.projection_sha256()
                src_sections = src_note.section_index()
            except Exception:
                _raise_detached(ArtifactUnavailableError())
                raise  # pragma: no cover
            if (src_note.revision != auth_src.revision
                    or src_body_sha != auth_src.body_sha256
                    or (auth_src.projection_sha256 is not None and src_proj_sha != auth_src.projection_sha256)
                    or any(section.key() not in src_sections for section in auth_src.sections)):
                _raise_detached(AdoptionPolicyError('precondition_stale', 'Supporting source changed; renewed preview required', status_code=409))

        authoritative_preconditions = tuple(
            SourcePrecondition(
                note_id=auth_src.note_id,
                revision=auth_src.revision,
                body_sha256=auth_src.body_sha256,
            )
            for auth_src in authoritative_sources
        )
        if tuple(sorted(proposal.source_preconditions, key=lambda item: item.note_id)) != authoritative_preconditions:
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Proposal source closure does not match authoritative artifact sources', status_code=409))

        # Re-verify target note revision, body hash, and manual annotations revision.
        target = _safe_lookup_source(live_sources, proposal.canonical_target_note_id, fail_error_factory=ArtifactUnavailableError)
        if target is None or target.workspace_id != proposal.workspace_id or target.deleted:
            _raise_detached(ArtifactUnavailableError())
        try:
            target.validate()
            target_body_sha = target.body_sha256()
        except Exception:
            _raise_detached(ArtifactUnavailableError())
            raise  # pragma: no cover
        if (target.revision != proposal.expected_target_revision
                or target_body_sha != proposal.expected_target_body_sha256
                or target.manual_annotations_rev != proposal.expected_manual_annotations_rev):
            _raise_detached(AdoptionPolicyError('precondition_stale', 'Canonical target or manual annotations changed; renewed preview required', status_code=409))

        # Recompute the authoritative diff and confirmation digest from live target + authoritative payload.
        (
            _expected_body,
            auth_proposed_body_sha256,
            auth_unified_diff,
            auth_diff_sha256,
            auth_preserves_bom,
            auth_line_ending,
            auth_ends_with_newline,
        ) = _compute_adoption_diff(
            target.body,
            record.manifest.payload_markdown,
            mode=proposal.mode,
            target_note_id=target.note_id,
            target_revision=target.revision,
        )
        if (proposal.proposed_body_sha256 != auth_proposed_body_sha256
                or proposal.unified_diff != auth_unified_diff
                or proposal.diff_sha256 != auth_diff_sha256
                or proposal.preserves_bom != auth_preserves_bom
                or proposal.line_ending != auth_line_ending
                or proposal.ends_with_newline != auth_ends_with_newline):
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Proposal diff does not match authoritative target and artifact payload', status_code=409))

        authoritative_digest = _compute_proposal_digest(
            workspace_id=record.manifest.workspace_id,
            derived_artifact_id=record.manifest.artifact_id,
            derived_artifact_version=record.manifest.version,
            derived_payload_sha256=record.manifest.payload_sha256,
            generator_version=record.manifest.generator_version,
            rule_version=record.manifest.rule_version,
            schema_version=record.manifest.schema_version,
            canonical_target_note_id=target.note_id,
            expected_target_revision=target.revision,
            expected_target_body_sha256=target_body_sha,
            expected_manual_annotations_rev=target.manual_annotations_rev,
            mode=proposal.mode,
            proposed_body_sha256=auth_proposed_body_sha256,
            diff_sha256=auth_diff_sha256,
            preserves_bom=auth_preserves_bom,
            line_ending=auth_line_ending,
            ends_with_newline=auth_ends_with_newline,
            required_access_version=current_access.access_version,
            manual_annotations_untouched=True,
            requires_human_confirmation=True,
            automatic_write_allowed=False,
            source_preconditions=authoritative_preconditions,
        )
        if authoritative_digest != confirmed_proposal_digest or authoritative_digest != proposal.proposal_digest:
            _raise_detached(AdoptionPolicyError('confirmation_digest_mismatch', 'Confirmation digest does not match authoritative proposal', status_code=409))

        # Final live barrier before concluding precondition check.
        final_access = _verify_live_access_barrier(
            current_access,
            expected_access_version=expected_access_version,
            workspace_id=proposal.workspace_id,
            live_policy=live_policy,
        )
        if (final_access.access_version != proposal.required_access_version
                or not final_access.can_write(proposal.canonical_target_note_id)
                or not final_access.can_read_all(sp.note_id for sp in authoritative_preconditions)):
            _raise_detached(ArtifactUnavailableError())

        # Even after all preconditions pass, live adoption execution remains gated behind 404.
        if not check_only:
            _raise_detached(AdoptionUnavailableError())
        return AdoptionPreconditionResult(
            preconditions_satisfied=True,
            execution_allowed=False,
            guard_status_code=404,
            guard_reason='adoption_deferred_404',
            proposal_digest=authoritative_digest,
        )
