# Issue 36: local derived publication and explicit adoption

Base: fetched dev `d446e965db43a79ef5a06f067e56c74a38d8ea84`.
Verified merged PR34, PR37, PR39 and RFC28 ancestry. Parent29/full35 stay open.
This scaffold defines intended behavior, not implemented acceptance evidence.

## Ownership and bounded scope

One backend owner: new artifact domain/service/migration/adoption modules,
app/main.py routes, app/migrations.py registration and dedicated SQL tests/docs.
Existing store.save remains the sole canonical writer; no new worker/indexer.
No frontend, M2 workspace/editor/CSS/harness, MCP writes, providers or connectors.
C1/Jev defaults stay off. No deployment or production migration.

Local rules produce excerpts and Markdown heading/wiki-link signals, not LLM
summaries, extracted facts/entities or ontology reasoning. Typed kinds remain
wiki/summary/ontology with explicit rule/schema versions and untrusted-data labels.
Artifacts live in immutable version/provenance tables and a separate current
projection, never user Markdown. No embeddings or external generation needed.

## Publication and exposure

Owner publication binds an expected current version, exact direct canonical
UUID/revision/UTF-8 body and section hashes, and exact artifact dependency versions.
Every publication expands the full transitive DAG, bounds its size/depth, rejects
cycles/cross-workspace dependencies and validates current source hashes/liveness
and ALL live permissions under the exclusive policy lock. Immutable versions and
the current projection commit together; identical retries return the same result,
conflicting expected versions fail closed. No partial version is exposed.

Every read/search/status/graph/citation candidate must validate the full closure
and live scope/token allowlist BEFORE ranking or metadata assembly. Unknown,
unauthorized, invalidated and stale objects share a generic unavailable response;
lists/counts derive only from eligible objects. Existing note retrieval/graph and
read-only MCP remain unchanged; derived retrieval has an explicit separate API.
There is no result cache. Existing buffered access_version barrier remains final.

Conservative durable invalidation follows every access_version change. Publication
also changes that epoch to fence buffered old-head responses; only its already
validated dependency closure and new head are restored current in that same
transaction. Other heads remain unavailable until explicit re-publication.
Every read independently rechecks immutable sources/dependency versions, so neither
persisted current status nor policy epoch grants access. Source deletion/edit,
revocation, dependency replacement and restart cannot revive stale payloads.

## Adoption contract and deferrals

Initially support create-new-note and append-to-existing-note only. Append keeps
all original target bytes intact as a prefix; preview includes exact resulting
Markdown and unified diff. General replacement/move/manual taxonomy/CRDT editing
are deferred, not completed. Existing C1 write fence must reject append to a
collaboration document; new note creation retains existing parent/write policy.

Preview is authenticated/CSRF-protected and rate-bounded. It validates every
transitive source, target/parent permission and current revision, then issues an
opaque single-use expiring token stored only as a hash. Bind token to user,
workspace, session, artifact/version, exact diff/operation/target/parent revisions,
source closure and current policy epoch. Confirm is a separate authenticated
request with token, diff hash and explicit fixed confirmation phrase; a boolean
alone is rejected. The server never accepts a replacement body at confirmation.

Confirm rechecks all permissions, session wall-time expiry, source/dependency
versions, policy epoch and target revision under one transaction, invokes existing
store.save, and consumes the token with the canonical metadata/jobs commit.
Replay returns only the same permitted receipt after fresh authorization; a
conflict requires a new preview/token. S3-before-SQL orphan behavior is inherited,
never mislabelled a distributed transaction. No worker/adoption auto-write.

This is a backend protocol, not proof of physical human presence. Future UI must
display the exact diff and require deliberate confirmation; synthetic tests
exercise the protocol and never claim that an automated client is a human.
No frontend UI or broad write grant is introduced here.

## Acceptance gates

Dedicated real PostgreSQL tests cover DAG/cycles/diamonds, cross-tenant/token
narrowing, hidden-source noninterference, policy/source changes during publication
and after preview, durable invalidation/restart, replay/crash/rollback races,
injection text treated as data and BOM/frontmatter/wiki preservation. SQL fixtures
with mocked S3 are not actual service acceptance. Exact-head CI and independent
Code Reviewer COMMENT through PM are required; material fixes need re-review.
One bounded real-service fixture needs an explicit PM slot grant first. No model
cache or provider is necessary for deterministic artifact/adoption cases.
