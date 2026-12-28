# Derived artifact publication, live-exposure, and adoption-preview gating

Tracking: `#36` (parent `#29`, item 1816). Base: fetched `origin/dev`
`d1f05efa9c50e346b8fc67ac269ce8ac2b91cfc5`.

This is a focused, pure-Python backend gating contract slice
(`app/knowledge_artifacts.py`, `tests/test_derived_artifacts.py`, and this
document). It is strictly file-disjoint from parallel frontend/C2 work and does
not modify `frontend/`, `app/llm/` (PR #56), `app/migrations.py`, `app/main.py`,
`app/mcp_surface.py`, `app/artifact_service.py`, `app/artifact_adoption.py`, or
any live API route.

## Relationship to merged foundation

- **PR #34 / #29 foundation**: `app/domain/knowledge.py` and `app/chunking.py`
  own canonical UTF-8/projection hashing and section chunking. This module
  reuses their exact non-normalized UTF-8 SHA-256 and `markdown-sections-v1`
  section hashes rather than duplicating them.
- **PR #42 (`docs/derived-artifact-contract.md`)**: `app/artifact_service.py`
  and `app/artifact_migration.py` own the PostgreSQL persistence tables and
  default-off HTTP routes (`DERIVED_ARTIFACTS_ENABLED`), while
  `app/artifact_adoption.py` and `app/main.py` enforce unconditional `404`
  adoption deferral. Those files remain untouched.
- **PR #54 (`docs/mcp.md`) and PR #56 (`docs/a2-connector-foundation.md`)**:
  read-only MCP scope and mock-only A2 connector contracts remain untouched and
  active. No network, provider, LLM, database, or filesystem I/O exists here.

## Executable gating contract (`app/knowledge_artifacts.py`)

### 1. Typed provenance and manifest contract

`DerivedArtifactManifest` explicitly binds:

- `generator_version`, `rule_version`, and `schema_version` (non-empty bounded
  version tokens; unversioned or malformed manifests are rejected).
- Exact direct canonical `SourceProvenance` entries: canonical lowercase
  `note_id` UUID, positive integer `revision`, exact non-normalized UTF-8
  `body_sha256` (preserving UTF-8 BOM, CRLF/LF line endings, and Unicode
  composition), optional `projection_sha256`, and non-empty `SectionProvenance`
  tuples (`anchor`, `start_line`, `end_line`, `content_sha256`).
- Explicit pinned `ArtifactDependency` tuples (`artifact_id`, `version`),
  bounded payload UTF-8 SHA-256 verification, `untrusted_data=True`, and a
  truthful local-signal `interpretation` label (no entity/fact extraction claim).

### 2. Publication gate and deterministic invalidation

`DerivedArtifactGate.publish(...)` enforces:

- Structural validation before any state lookup; authorization precedes
  existence/revision/hash checks to avoid hidden-source metadata oracles.
- Live owner permission (`role == 'owner'`, no read-only token), matching
  `workspace_id`, and matching live `access_version` at both pre-check and
  final commit barrier (including via a live policy callback).
- Monotonic immutable versioning (`expected_version == 0` / `version == 1` for
  new artifacts; `expected_version == current` / `version == current + 1` for
  updates).
- Rejection of stale or deleted source revisions, body/section/projection hash
  mismatches, conflicting diamond source provenance, cross-workspace
  dependencies, direct self-dependencies (`A -> A`), 2-hop and multi-hop cycles
  (`A -> B -> A`, `A -> B -> C -> A`), and depth (`> 8`) or node (`> 32`)
  closure limits.
- Deterministic invalidation propagation: `invalidate_on_source_change(...)`
  and `invalidate_on_dependency_change(...)` mark all direct, multi-hop, and
  diamond downstream dependents `INVALIDATED` without affecting unrelated
  artifacts. Even if eager invalidation has not run, dynamic re-verification on
  every read, search, or preview still fails closed on changed/deleted sources
  or replaced upstream heads.

### 3. Live intersection-permission exposure gate

`read_artifact(...)`, `search_artifacts(...)`, and `propose_adoption(...)`
enforce:

- Persisted `published_access_version` or `status == 'current'` never grants
  access on its own.
- Live `access_version` equality, non-revoked session/token state, matching
  `workspace_id`, and live read-permission intersection across **every**
  transitive canonical source (including MCP `token_allowlist` narrowing).
- Pre-ranking authorization in `search_artifacts(...)`: ineligible artifacts
  are filtered out before scoring, ranking, or output assembly, with no
  pre-filter counts or hidden-source influence.
- Two-phase barrier verification (entry + final exposure) so mid-operation
  revocation or allow-then-revoke races fail closed before returning results.
- Zero metadata leakage: exposure denials — including ordinary exceptions
  raised by `live_policy` callbacks (entry, mid-search, or final barriers) or
  exposure-time `live_sources` lookup failures — raise a fresh detached
  `ArtifactUnavailableError` (`404`, `'Artifact unavailable'`) with
  `__cause__ = None`, `__context__ = None`, and `__suppress_context__ = True`,
  exposing no hidden note UUIDs, titles, snippets, counts, raw provider
  exception text, or distinguishing reasons. Process-control exceptions
  (`BaseException` such as `KeyboardInterrupt` / `SystemExit`) are never
  swallowed or converted. Publication-time `live_policy` failures fail closed
  with a fresh detached `PublicationGateError('access_denied', ...)`.

### 4. Reviewable adoption-diff proposal contract (default-OFF / 404 guard)

`propose_adoption(...)` and `verify_adoption_preconditions(...)` define the
pure preview and precondition contract while keeping live adoption disabled:

- **Default-OFF / adoption-404 guard**: `AdoptionGateConfig()` defaults to
  `enabled=False, allow_preview_only=False`. Calling `propose_adoption(...)`
  with defaults unconditionally raises `AdoptionUnavailableError` (`404`,
  `'Adoption unavailable'`). Attempting to construct
  `AdoptionGateConfig(enabled=True)` is rejected (`adoption_deferred_404`,
  `404`).
- **Strict canonical and manual separation**: derived artifacts stay separate
  from canonical Markdown and manual annotations (`manual_annotations_untouched
  = True`, `expected_manual_annotations_rev` bound in the proposal digest).
  Requests attempting `auto_apply=True`, `require_human_confirmation=False`, or
  `modify_manual_annotations=True` are rejected unconditionally.
- **Deterministic reviewable preview**: when an isolated test explicitly passes
  `AdoptionGateConfig(allow_preview_only=True)`, preview first enforces the
  full live transitive source intersection gate and live target write
  permission, then builds a deterministic `AdoptionProposal` containing a
  unified diff, BOM/line-ending/trailing-newline visibility, exact artifact
  `generator_version`/`rule_version`/`schema_version`, exact transitive
  `SourcePrecondition` records, `required_access_version`,
  `requires_human_confirmation=True`, `automatic_write_allowed=False`,
  `sharing_policy_gate_pending=True`, `execution_status='deferred_404'`, and a
  deterministic `proposal_digest`.
- **Precondition verification without execution**:
  `verify_adoption_preconditions(...)` never trusts a caller-supplied digest
  string or truncated source list: it recomputes `diff_sha256` and the
  canonical confirmation digest directly from actual proposal fields, resolves
  the authoritative artifact manifest and full transitive source closure from
  the registry, recomputes the authoritative diff against the live canonical
  target and authoritative artifact payload, and rejects unconfirmed proposals,
  tampered diffs/hashes, omitted/revoked/stale authoritative sources, digest
  mismatches, automatic writes, stale target/manual-annotation revisions or
  hashes, and revoked/changed `access_version`. Even when all preconditions
  pass, execution remains blocked behind the `404` deferral guard and zero
  canonical writes exist.

## Remaining open gates

- Issues `#29`, `#30`, `#31`, `#35`, and `#36` all remain **OPEN**.
- Mock-only A2 connector guards (`app/llm/`), `DERIVED_ARTIFACTS_ENABLED`
  default-off gates, and unconditional adoption-404 routes (`app/main.py`,
  `app/artifact_adoption.py`) remain active.
- Live adoption execution remains blocked on an explicitly approved
  sharing/audience-containment and declassification policy (see PR #42 review
  `6521579652`), renewed human-confirmation UX, real-stack synthetic
  PostgreSQL/S3/TLS acceptance, and independent exact-head Code Reviewer
  review. No deployment or change to live `rag.sanhouse.kr` is authorized.
