# A3 scoped cited QA and human-confirmed action-preview contracts

Tracking: `#31` (parent `#29`, item 1816). Base: fetched `origin/dev`
`f2cde5e0d40a295944ee3b7745006cb453bbceae`.

This is a focused, pure-Python, default-OFF / local-only A3 contract slice
(`app/knowledge_qa.py`, `tests/test_knowledge_qa.py`, and this document). It is
strictly file-disjoint from parallel frontend/C2 work and does not modify
`frontend/`, `app/llm/` (PR #56), `app/knowledge_artifacts.py` (PR #64),
`app/migrations.py`, `app/main.py`, `app/mcp_surface.py`, or any live API route.

No network, provider, LLM, database, filesystem, environment, or canonical-write
calls exist here.

## Relationship to merged foundation

- **PR #34 / #29 foundation (`app/chunking.py`, `app/domain/knowledge.py`)**:
  reuses exact non-normalized UTF-8 SHA-256 hashing and `markdown-sections-v1`
  section chunking without modifying those modules.
- **PR #56 (`docs/a2-connector-foundation.md`, `app/llm/`)**: mock-only A2
  connector contracts and detached error-sanitization hygiene remain untouched
  and active. A3 QA does not require or invoke A2 connectors or any network
  provider.
- **PR #64 (`docs/knowledge-derived-gating.md`, `app/knowledge_artifacts.py`)**:
  reuses `CanonicalSourceState`, `LiveAccessSnapshot`, `DerivedArtifactGate`,
  `SourcePrecondition`, and exact UTF-8/canonical JSON hashing without modifying
  PR #64 files. Action-preview confirmation verification applies the PR #64
  Round 1 lesson directly: never trust caller-supplied confirmation digests or
  truncated source precondition lists.
- **PR #54 (`docs/mcp.md`, `app/mcp_surface.py`)**: read-only MCP boundaries
  remain untouched and strictly enforced. Token/MCP sessions cannot propose or
  confirm write actions, and MCP write expansion is rejected unconditionally.

## Executable contract (`app/knowledge_qa.py`)

### 1. Pre-ranking live-permission filtering and hidden-source non-interference

`ScopedQaEngine.answer_question(...)` enforces a two-phase live policy barrier
(entry + final exposure) and filters every candidate source BEFORE scoring,
corpus statistics, vector RRF, graph/fact expansion, reranking, and prompt
assembly:

- **Canonical note filtering**: iterates only live `effective_readable_ids()`
  (incorporating workspace scope, non-revocation, and MCP `token_allowlist`
  narrowing), discarding deleted or cross-workspace notes before inspecting any
  hidden note.
- **Derived artifact intersection filtering**: optional derived artifacts are
  resolved through `DerivedArtifactGate.read_artifact(...)` so any artifact
  transitively depending on a hidden, stale, or revoked source is excluded
  before scoring.
- **Vector, graph, and fact filtering**: optional `vector_scores`, `GraphEdge`
  records, and `SupportingFact` records are filtered BEFORE ranking/traversal.
  An edge or fact is visible only when every endpoint AND every entry in
  `supporting_source_ids` is in the live authorized set in the caller's
  workspace.
- **Authorized-only corpus statistics, reranker input, and full-influence final
  barrier**: document frequency, IDF, RRF rank positions, 1-hop graph bonuses,
  reranker candidate lists, and `UntrustedPromptEnvelope` snippets are computed
  strictly from the authorized subset. Hidden sources never affect paths,
  counts, snippets, scores, traces, or citation ordering. At the final exposure
  barrier, live authorization is rechecked across the ENTIRE influencing source
  set (every canonical note that contributed to corpus statistics/ranking, every
  graph/fact endpoint and supporting source, every transitive derived-artifact
  source, and every cited source), failing closed if any influencing source was
  revoked mid-flight even at the same `access_version`.

### 2. Exact cited QA contract (zero-LLM offline usable)

`ExactCitation`, `AnswerClaim`, `RetrievalTrace`, `UntrustedPromptEnvelope`,
`CitedQaResponse`, and `validate_cited_answer(...)` enforce:

- Every claim binds to one or more `ExactCitation` records containing exact
  accessible canonical `workspace_id`, `note_id` UUID, `revision`, exact
  non-normalized UTF-8 `body_sha256`, section `anchor`/`start_line`/`end_line`/
  `section_sha256`, and exact character `span_start`/`span_end`/`span_sha256`/
  `excerpt`.
- Uncited claims, stale or deleted revisions, body/section/span hash mismatches,
  and cross-workspace citations are rejected fail-closed. Live read permission
  is checked before canonical existence/revision/hash inspection to prevent
  hidden-source metadata oracles.
- Default execution (`synthesizer=None`) is 100% local and deterministic with
  zero LLM/network calls (`network_called=False`, `llm_called=False`,
  `can_mutate=False`). An honest `no_evidence` status is returned when no
  authorized evidence matches.
- Only visible `RetrievalTrace` metadata is exposed (`mode`, `query_sha256`,
  `access_version`, `methods_used`, `authorized_candidate_count`,
  `cited_source_ids`, `cited_revisions`, `status`). Hidden chain-of-thought or
  private prompt keys (`reasoning`, `chain_of_thought`, `thought`, `scratchpad`,
  `system_prompt`, etc.) are rejected recursively by `reject_hidden_reasoning`.
- Retrieved snippets are isolated inside `UntrustedPromptEnvelope` with
  `untrusted_data=True` and a fixed non-overridable system policy string.

### 3. Human-confirmed action-preview contract (default-OFF, preview-only)

`ActionPreviewConfig`, `ActionPreviewProposal`, `ActionPreviewGate`, and
`ActionConfirmationResult` define deterministic preview and confirmation
verification for `create_note`, `edit_note`, and `move_note`:

- **Default-OFF / execution-disabled guard**: `ActionPreviewConfig()` defaults
  to `enabled=False, allow_preview_only=False, allow_mcp_write=False`.
  Calling `propose_action(...)` with defaults unconditionally raises
  `ActionPreviewUnavailableError` (`404`). Setting `enabled=True` or
  `allow_mcp_write=True` is rejected unconditionally.
- **Strict write and confirmation guards**: requests with `auto_apply=True`,
  `require_human_confirmation=False`, `human_confirmed=False`,
  `confirmation_actor != 'human'` (blocking model-simulated confirmation),
  `modify_manual_annotations=True`, `mcp_origin=True`, or any token-scoped
  session (`access.token_id is not None`) are rejected unconditionally.
- **Authoritative digest recomputation and full transitive closure**:
  `verify_action_confirmation(...)` never trusts caller-supplied
  `confirmation_digest`, `diff_sha256`, or truncated `source_preconditions`. It:
  1. Recomputes `diff_sha256` from `proposal.unified_diff` and recomputes the
     canonical digest directly from supplied proposal fields.
  2. Resolves the immutable authoritative issued specification from
     `ActionPreviewGate` and expands its full live transitive source closure
     (including supporting citations, direct supporting sources, and transitive
     sources of any pinned `DerivedArtifactGate` artifacts).
  3. Checks live readability across EVERY authoritative transitive source FIRST
     to fail closed without metadata oracles.
  4. Re-verifies live target write permission, authoritative ancestry/destination
     policy (requiring a complete `note_parents` hierarchy for `move_note` and
     for any non-root `destination_parent_id`, distinguishing explicit `None`
     roots from missing keys, failing closed when `note_parents` is omitted or
     incomplete, and rejecting self-moves, unauthorized destination parents, and
     ancestry cycles), live target revision/body/manual-annotation preconditions,
     and live supporting source revisions/hashes.
  5. Recomputes the authoritative unified diff, `proposed_body_sha256`,
     `diff_sha256`, and `confirmation_digest` directly from live canonical state
     and authoritative proposal fields.
  6. Re-checks the final live access barrier. Even when all preconditions pass,
     default verification (`check_only=False`) still fails closed with `404`
     (`ActionPreviewUnavailableError`), and `check_only=True` returns
     `execution_allowed=False, guard_status_code=404`. Zero canonical writes
     exist.

### 4. Fail-closed sanitized policy and source callback errors

All `live_policy`, `live_sources`, `vector_scores`, `note_parents`, `reranker`,
and `synthesizer` callbacks catch every ordinary `Exception` (including module
domain exceptions such as `KnowledgeQaError` / `CitationValidationError` raised
by callbacks), eagerly materialize callback-returned mappings/containers inside
the same sanitized boundary so lazy `Mapping` operations cannot bypass
detachment, clear local callback/container references, and re-raise a fresh
detached generic error (`QaUnavailableError` or `ActionPreviewUnavailableError`)
with `__cause__ = None`, `__context__ = None`, and `__suppress_context__ = True`.
Local response/citation validation runs outside the callback catch on the plain
materialized snapshot so local validation codes remain intact. Hidden-source
UUIDs, titles, counts, and raw provider messages never escape. Process-control
exceptions (`BaseException`, including `KeyboardInterrupt` and `SystemExit`)
are never swallowed or converted.

## Remaining open gates

- Issues `#29`, `#30`, `#31`, `#35`, and `#36` all remain **OPEN**.
- Mock-only A2 connector guards (`app/llm/`), `DERIVED_ARTIFACTS_ENABLED`
  default-off gates, unconditional adoption-404 routes (`app/main.py`,
  `app/artifact_adoption.py`), and read-only MCP boundaries (`app/mcp_surface.py`)
  remain active and untouched.
- Future live A3 HTTP/UI/execution integration remains gated on approved
  sharing/declassification policy, human-confirmation UX (M3), real-stack
  synthetic PostgreSQL/Neo4j/S3/TLS acceptance, and independent exact-head Code
  Reviewer review. Live `rag.sanhouse.kr` stays untouched.
