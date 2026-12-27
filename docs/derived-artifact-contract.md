# Issue 36: local derived publication and explicit adoption

Base: fetched dev `d446e965db43a79ef5a06f067e56c74a38d8ea84`.
Verified merged PR34, PR37, PR39 and RFC28 ancestry. Parent29/full35 stay open.
This is the implementation contract. Source/fixture checks are distinct from
real-service acceptance and independent review; no overall completion is claimed.

## Ownership and bounded scope

One backend owner: new artifact domain/service/migration/adoption modules,
app/main.py routes, app/migrations.py registration and dedicated SQL tests/docs.
Existing store.save remains the sole canonical writer; no new worker/indexer.
Its only extension is an internal bounded-I/O option selecting the existing
two-second/one-attempt S3 client; it grants no authority or CRDT bypass.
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
Create requests use `artifact_id: null, expected_version: 0`; the server assigns
the UUID. Updates require the current UUID/version. Durable identifiers and
user-scoped request hashes survive source-triggered payload purge, preventing
identity/version reuse and lost-response retries from creating a new artifact.
Retention caps are 64 lifetime identifiers, 512 publication receipts, eight
versions per identifier, 32 DAG nodes/depth eight, 64 source notes, and 64 KiB each
for payload/provenance. Reaching a cap fails closed; no automatic audit deletion.

Every read/search/status/graph/citation candidate must validate the full closure
and live scope/token allowlist BEFORE ranking or metadata assembly. Unknown,
unauthorized, invalidated and stale objects share a generic unavailable response;
lists/counts derive only from eligible objects. Existing note retrieval/graph and
read-only MCP remain unchanged; derived retrieval has an explicit separate API.
There is no result cache. Existing buffered access_version barrier remains final.
The bounded DAG walk memoizes validated nodes only inside its current caller's
policy-locked transaction, to avoid exponential diamond traversal; it never
persists or shares authorization/results across callers or requests. Publication's
final source proof uses a fresh walk after writes.

Durable content invalidation targets source revisions and transitive dependency
head replacements. Unrelated hidden-source changes must not alter stable public
payloads, counts or rankings. ACL revocation changes per-caller eligibility through
fresh live intersection checks, not a global content status affecting other
still-authorized readers. There is no cached grant or result to revive.
Publication changes access_version to fence buffered old-head responses; the
existing global barrier can transiently reject an in-flight response on any policy
change, but does not invalidate unrelated stored content projections.
Explicit owner publication may revalidate invalidated dependencies, including a
diamond DAG, but only their current head versions with exact still-current source
hashes and all live permissions; invalidated reads alone never restore anything.
Every read independently rechecks immutable sources/dependency versions, so neither
persisted current status nor policy epoch grants access. Source deletion/edit,
revocation, dependency replacement and restart cannot revive stale payloads.
Canonical tombstones synchronously purge payload versions across the flattened
transitive source closure, with dependent projection/adoption cleanup in the same
SQL transaction. Immutable means no in-place version/provenance rewrite, not
indefinite retention of deleted-source plaintext. Metadata identity/request
tombstones remain inaccessible through read/search APIs. Migration 12 is additive;
its downgrade entry always refuses automatic removal of provenance/fences.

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
Durable admission permits ten previews and thirty confirmation attempts per
user/workspace/ten minutes, including rejected well-formed confirmations. Separate
committed admission is never an authorization grant. Receipts cap at 512/workspace;
five-minute expiry and one-time apply are checked with database wall time.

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

## API and default-off activation

`DERIVED_ARTIFACTS_ENABLED` is absent/off by default; all five new routes return
unavailable unless a separately authorized fixture explicitly opts in. No checked-in
Compose/default launch flag enables it. There are no MCP additions or model calls.

- GET `/api/knowledge/artifacts?q=`: only eligible current artifacts, at most 20;
  no pre-filter totals or unavailable IDs. Dependency graph/citations are assembled
  only after the whole source intersection passes.
- GET `/api/knowledge/artifacts/{id}`: same live closure gate and generic404.
- POST `/api/knowledge/artifacts`: exact request_id/artifact_id/expected_version/
  kind/sources/dependencies object. Source entries bind note_id/revision/
  content_sha256/projection_sha256 and section content_hash/anchor/start_line/
  end_line. Direct canonical hashes use existing canonical-knowledge-v1 identity
  and markdown-sections-v1 without normalization. Dependencies bind ID/version.
- POST `/api/knowledge/adoptions/preview`: exact artifact_id/version/operation/
  target_id/expected_revision/title/parent_id/expected_parent_revision fields.
  Create has null target/revision; append has exact target/revision and null title/
  parent fields. Parent creation requires its current revision/write permission.
- POST `/api/knowledge/adoptions/confirm`: only token/diff_sha256/confirmation,
  with confirmation exactly `adopt the reviewed diff`. Single-use apply; duplicate
  confirmation returns only the original canonical receipt after renewed session,
  source-intersection and result-write checks, never another write. Source deletion
  may purge the receipt; revoked/expired sessions cannot replay it.

Every route retains existing session, exact Origin/CSRF, no-store and buffered
policy barriers. SQL lock/statement deadlines are three/fifteen seconds with
sanitized busy503; bounded loops are not claimed as native cancellation. The
line-oriented unified diff is supplemented by exact proposed Markdown and before/
after UTF-8 byte hashes so BOM/no-final-newline details are not hidden by display.

## Acceptance gates

Dedicated real PostgreSQL tests cover DAG/cycles/diamonds, cross-tenant/token
narrowing, hidden-source noninterference, policy/source changes during publication
and after preview, durable invalidation/restart, replay/crash/rollback races,
injection text treated as data and BOM/frontmatter/wiki preservation. SQL fixtures
with mocked S3 are not actual service acceptance. Exact-head CI and independent
Code Reviewer COMMENT through PM are required; material fixes need re-review.
One bounded real-service fixture needs an explicit PM slot grant first. No model
cache or provider is necessary for deterministic artifact/adoption cases.
