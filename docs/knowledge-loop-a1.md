# A1 implementation contract

Issue #29; base `b8e70674b64cd74b635814a6624cd1deba90c220` includes C1 #26
and RFC #28. The owner-authorized backend handoff follows those merges.

The existing `jobs(note_id,wanted)` transaction is the only scheduling boundary.
It promises latest-state convergence, not delivery of every revision. HTTP saves
and experimental C1 materialization retain their canonical commit/ack behavior.
CRDT epoch/sequence are not Markdown revision or live access version.

This change targets bounded retry/dead-letter and scoped status/control,
exact-byte canonical snapshot fences, incremental embedding reuse and local
source lexical/wiki fallback. Separate derived artifact provenance is a schema
foundation; generated wiki, ontology, entity extraction and summaries are not
claimed. No frontend, provider, connector, production enablement or deployment
is included. C1 remains experimental and disabled by default.

Required evidence includes unit/source checks, strict/Biome/build/Markdown,
real-service queue/restart/permission races and exact-head independent review.
Real-stack acceptance requires the PM's shared-slot reservation. M2 owns UI;
backend states must not be rendered as a new status pill in this change.

Remaining issue criteria and verification limits will be recorded explicitly in
the PR; a scaffold or mocked test is not real persistence acceptance.

## Source and completion boundaries

Ordinary save and C1's accepted content-changing materialization retain the same
transactional `jobs` upsert. No raw edit, presence packet or CRDT ack is consumed.
Migration 10 applies a 500 ms trailing delay to reset/new pending jobs; newer
saves reset failure/cancel state and coalesce before processing. It backfills
missing jobs with `ON CONFLICT DO NOTHING`; repeated migration entry is inert.

The one worker takes shared live `POLICY_LOCK`, then settings, note and job locks.
It reloads canonical workspace/note UUID, Markdown revision and exact UTF-8 body
SHA-256. A separate framed projection hash includes title, body and tombstone.
`policy_epoch` is sampled live from `access_version`; it is never a persisted
write permission. Internal system projection needs no user-session grant; every
status/retrieval caller still resolves live scope before selection and the existing
buffered response barrier checks revocation before exposure. Content/revocation
mutations serialize against worker publication. CRDT epoch and sequence remain
separate, unchanged and are not invented as A1 provenance fields.

Older wanted revisions advance to canonical current truth; future wanted revisions
fail before projection. Completion compares wanted, canonical revision/workspace
and the live policy version before marking indexed and deleting that exact job.
SQL work uses a savepoint. PostgreSQL crash/rollback retains the job; a Neo4j
commit before a later SQL failure is replayed idempotently, not described as a
distributed atomic commit. No stage is marked complete until SQL commits.

## Incremental projections and local fallback

Section vectors reuse only identical framed title/heading/content, chunker/rule
version and model fingerprint within the same locked source UUID. Legacy windows
have their own input identities and remain compatible. The fingerprint covers
ONNX, tokenizer/config/vocabulary assets, pinned inference/tokenizer libraries
and 384 dimensions. Existing rows without identities rebuild once. Removed chunks
are deleted; changed title, section input or model generation cannot reuse old
vectors. Canonical bytes, BOM, composition, frontmatter, line endings, unsupported
syntax and immutable revision objects are not rewritten.

Neo4j refresh touches the changed source plus at most 999 incoming title/ID
dependents, rather than globally deleting LINKS. SQL source wiki resolution is
authoritative for read results, including ambiguity, tenant isolation and
unindexed notes; graph projection fanout beyond that bound is not completeness
evidence. Graph/vector driver failures do not prevent keyword/source-wiki reads.

Keyword search builds section citations directly from authorized canonical notes,
without loading a model, tokenizer or graph driver. Hybrid falls back when the
local model is unavailable and includes canonical unindexed lexical matches.
Canonical lexical candidate selection is bounded to 200 matching notes, followed
by section scoring and 20 results; this is not a corpus-scale recall guarantee.
Graph output retains 5,000-node/20,000-edge bounds. Source reads require canonical
PostgreSQL; “offline” means no model/provider/download/Neo4j dependency, not an
offline replica of the server.

Runtime model construction now uses `local_files_only=True`. Missing assets
produce bounded job failures and truthful unavailable semantic search; they never
trigger a download. Operators must provision the pinned model cache separately
before semantic acceptance. This PR does not perform provisioning, provider calls
or downloads. Fingerprinted assets must remain immutable for a process lifetime.

## API and future UI contract

`GET /api/notes/{uuid}/knowledge` requires live note read scope. It returns current
`revision`, an `indexed` boolean, `state` (`compiling`, `ready`,
`needs_attention`), the pending `job` (wanted, attempts, cancellation and next try),
a current-revision `projection` (hash/model/reuse counts/completion time), at most
ten sanitized failure records, `max_attempts: 6`, and
`derived: {enabled: false, state: disabled}`. Ready means the currently enabled
indexing stages completed; it does not imply generated wiki or summaries exist.
Indexed and optional future compiling states are separate signals for M2/M3.

`POST` to the same route accepts `{action: retry|cancel, rev: integer}` through
the existing same-origin session/CSRF write guard. It reauthenticates under the
exclusive policy lock, requires live write scope and checks exact current revision.
Viewer/hidden/cross-tenant requests reveal no job metadata or failure counts.
Existing `/api/status` remains scoped and adds cancellation/dead-letter flags;
stored legacy error strings are mapped to a fixed sanitized code.

Jobs stop after six attempts with capped exponential delay plus <=1 s jitter.
Only `projection_failed` is retained, with at most ten terminal records per note.
New canonical work and explicit authorized retry reset the current queue state;
prior failure evidence remains. Cancellation stops the current job, not future
canonical saves. Neo4j acquisition/connect/retry and worker transactions are
bounded; a hard wall deadline for native embedding inference is an open gap.

## Derived data and rollback

Migration 10 creates separate artifact, source-provenance and dependency tables
for future wiki/summary/ontology outputs, with same-workspace composite foreign
keys, revision/section hashes, generator version and live-policy provenance.
There is no artifact writer, payload API or automatic adoption into Markdown.
No entity extraction, generated facts, summaries or reviewable adoption flow is
claimed. Future publication/read paths must verify every transitive source's live
permissions and exact revisions; the stored epoch never grants access.

Any access-version change invalidates all artifact statuses conservatively,
including transitive outputs. Source tombstone processing deletes dependent
artifacts transitively. This favors fail-closed correctness over incremental
artifact invalidation performance. Manual annotations are separate and untouched.
The rollback entry refuses an automatic downgrade, particularly once provenance
has been adopted; additive tables may remain. A separately reviewed backup and
rollback plan must preserve C1/workspace access fences.

## Evidence boundaries and remaining gates

`GRAPHSTEAD_TEST_POSTGRES=1 python -m unittest discover -s tests -p
'test_knowledge_sql.py' -v` creates and cleans a fresh private Unix-socket cluster,
using production migration/queue/policy SQL with text vector fixtures and injected
S3/embedding/graph adapters. It tests durability across a real PostgreSQL restart,
SQL rollback and simulated external partial commits, not real pgvector/S3/Neo4j
behavior. `tests/test_knowledge.py` tests exact-byte identities, incremental reuse,
cold keyword behavior, default denial and source wiki resolution. Pull-request CI
runs these alongside the existing Python/C1 tests; frontend CI remains separate.

Real local Compose acceptance (API/MCP/access/setup/C1), actual Neo4j partial
failure, real vector inference/model fingerprint validation, synthetic load,
bounded native inference and an atomic corpus-wide model-generation switch remain
unverified/unimplemented gates. Per-note transactional replacement preserves its
old index on failure, but is not an atomic corpus-wide generation switch. Generated
artifact publication/adoption and permission-intersection exposure remain future
work. This focused PR stays draft until required acceptance and independent
exact-head Code Reviewer review through PM resolve the relevant gates. No merge,
deployment, production collaboration enablement or frontend ownership is granted.
