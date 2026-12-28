# A1 generation cutover and policy-lock hygiene

Tracking: [#35](https://github.com/Theorvane/Graphstead/issues/35), parent #29.
This is implementation evidence for the scoped backend change only, not real-service
acceptance or permission to merge, deploy or enable any feature. #35 and #29 remain
OPEN until their real pgvector/Neo4j/S3/MiniLM runtime gates are re-proven on a
separately authorized stack.

## Scope

Only `app/generation_service.py`, `app/index_generations.py` (cutover guard),
`docs/a1-generation-switch.md` and `tests/test_generation_switch.py` are changed.
No frontend, C2, migrations, HTTP routes, store/worker policy code, provider/LLM,
Docker/compose or live-system edits are included. Default-off flags and manual/
derived artifact separation are unchanged. No model downloads, provider calls,
Docker containers or live service calls occur in source tests.

## Policy-lock lifetime

Local model fingerprint I/O hashes the configured model cache and can be slow.
`generation_service.status` and `generation_service.control` now perform a short
SQL-only preflight under the policy lock to authenticate, sample the live
`access_version` epoch and, for generation controls, read only the batch profile
needed to select the local fingerprint (or validate the requested build profile).
The fingerprint is computed strictly outside any `POLICY_LOCK` transaction.

A second short SQL-only transaction takes the shared (status) or exclusive
(control) lock and revalidates live authentication/owner role, session expiry
with `clock_timestamp()`, current `access_version`, and all action preconditions
before any mutation. An intervening change rejects with `409 Access changed;
retry request` without mutating the active generation; auth/role failures keep
their existing `401`/`403` semantics. Publish, rollback, discard and build keep
their existing conflict/not-found/lifecycle errors. Errors and logs carry fixed
messages and never include note bodies, tokens or filesystem details.

## Atomic corpus-wide cutover guard

Publication (promotion of a building candidate or rollback to a retired one)
still runs in one exclusive policy/authorization transaction and replaces the
whole workspace projection and generation head atomically. Before deleting any
active projection rows, `index_generations.validate` requires:

- Manifest rows equal every canonical workspace source UUID, including exact
  revision, UTF-8 content hash, projection hash and tombstone flag.
- No pending, cancelled or failed `jobs` row remains for any workspace source
  (the durable queue must be fully drained for this workspace).
- Every live (non-tombstone) source has a matching stage `knowledge_state` row
  with the exact candidate model fingerprint and source hashes; deleted sources
  have no stale state row.
- Stage `chunks`, `knowledge_legacy_inputs` and `retrieval_chunks` contain exactly
  the expected per-note part sets derived from the canonical legacy 600-character
  window rule and section rule (with one legacy input per chunk; missing or extra
  parts fail), every retrieval row matches the candidate fingerprint and manifest
  revision.

Any stale, mixed, failed or incomplete candidate is rejected with the existing
`409 Generation sources are incomplete or changed` response and leaves the
active generation, head, vectors and jobs untouched. Publication never deletes
the retired/previous generation schema, and all base-table replacement happens
inside the same transaction as the head switch, so a failed SQL cutover rolls
back the old active vectors and a later complete retry/rollback is clean. Rollback
must pass the same full guard against the currently live corpus.

## Local checks (JSON/SQL fixtures only)

- `tests/test_generation_switch.py`: unit lock-tracking fakes prove slow/stalled
  fingerprint I/O runs with no open connection or POLICY_LOCK holder for status,
  build and publish; post-fingerprint auth/access_version/state changes reject
  without mutating state; errors/logs leak no body/token. Isolated PostgreSQL
  fixture tests (`GRAPHSTEAD_TEST_POSTGRES=1`, private Unix-socket cluster owned by
  the test) prove stalled fingerprint lock availability, post-fingerprint
  rejection, pending/failed/mixed/missing-legacy/deleted-state cutover rejections
  preserving active data, missing-part multi-window/multi-section publish and
  rollback rejections, failed SQL cutover rollback preserving active vectors,
  complete atomic cutover and rollback, and secret-free errors/logs. Vectors use
  text fixtures; S3/graph/embedding adapters are injected.

## Remaining #35 real-service acceptance checklist

- [ ] Start a separately authorized disposable Compose stack from the exact
      tested head with real pgvector, Neo4j and S3-compatible storage; no live
      `rag.sanhouse.kr` or existing-system operations.
- [ ] Provision the approved read-only five-file multilingual MiniLM cache from
      the public manifest on Linux with `local_files_only`; verify asset hashes,
      zero downloads, exact fingerprint, incremental reuse, bounded batches and
      actual CPU/address-space/output/wall termination behavior.
- [ ] Exercise real staged build -> drain -> publish and -> rollback through the
      API/MCP surfaces, including restart, concurrent canonical edits, deletion,
      revocation/session expiry, pending/failed jobs, mixed/incomplete candidates
      and SQL/Neo4j partial failure replay; verify old vectors remain observable
      until commit and rollback restores the previous complete generation.
- [ ] Record exact tested head SHA, actual pull_request CI runs and independent
      Code Reviewer COMMENT through PM on that head; material fixes require
      re-review. Keep draft; no merge, approval, deployment, production enablement
      or live-service change is granted here.
