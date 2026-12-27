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

**OPEN SECURITY GATE: adoption sharing is not enforced.** Derived-view source
intersection ends at canonical adoption: the resulting Markdown follows the
existing target/new-note ACL, not the supporting sources' continuing intersection.
The implementation currently checks actor access/write authority but does NOT
prove that the target's effective audience is contained in every source audience,
and it implements no separately authorized declassification policy. An actor's
ability to read a source and write a target is not authorization to widen sharing.
Explicit confirmation alone must not be treated as that authorization.

Current actor checks are live authentication/session expiry, read access to all
transitive artifact sources, workspace create permission for a new note, write
permission/current revision for an append target and optional creation parent,
and the existing C1 fence. Neither create nor append compares effective target/
parent audience against all source policies. New notes use ordinary existing
creation/parent ACL behavior; append leaves the target ACL unchanged.

Preview discloses exact proposed Markdown/unified diff and before/after byte
hashes, artifact/version and operation. Its token binds the caller/session,
workspace, source closure, target revisions and observed global policy epoch.
It does NOT disclose or enforce an effective-audience comparison or a sharing/
declassification impact. The fixed phrase confirms that bound content operation;
it is not a declassification consent, human-presence proof or broader grant.

The completed real-service cases used public-source adoption and do not certify
restricted-source declassification. Keep `DERIVED_ARTIFACTS_ENABLED` absent/off;
no adoption enablement/readiness claim is supported while this enforcement gap
remains. Required negative cases before any such claim include restricted source
to unrestricted new note/target, inherited broader-parent audience, per-user/group
source grants versus broader target grants, transitive mixed-source restrictions,
and audience changes after preview. Expected safe behavior is denial without a
canonical write unless a separate reviewed declassification policy is explicitly
implemented and authorized. These cases are not currently proven to deny.

Specific independent security review question: should this bounded backend
support only audience-contained adoption, or defer adoption until an explicit
sharing/declassification design is approved? Review must assess missing audience
enforcement and preview disclosure; the token/phrase and ordinary write checks
must not be accepted as substitutes. No sharing policy is broadened by this note.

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

## Exact runtime evidence and limits

At implementation head `6c95e82ec944ba9445f693f8c445085f60449a93`, local full
source checks passed 119 Python tests (four explicit Linux-only skips on Mac),
strict/boundary/Markdown/C1interop/compile/whitespace and quality/frontend build.
All three actual pull_request CI jobs succeeded at that head:
[Knowledge](https://github.com/Theorvane/Graphstead/actions/runs/52114530720),
[Frontend](https://github.com/Theorvane/Graphstead/actions/runs/52114530666),
[C1](https://github.com/Theorvane/Graphstead/actions/runs/52114530662).

One PM-granted fresh model-free PostgreSQL/S3/TLS fixture passed 29 checks: initial
default-off/C1-off, exactly two legitimate owner/viewer logins reused through
staged-only app recreation, CSRF/viewer publication denial, exact publication
retry, full transitive privacy/cross-workspace denial, public-source create/append
diff/nonce/replay and real S3 exact bytes/history/jobs, preview policy/expiry/rate
denial, hidden-source edit/delete noninterference and transitive payload purge.
No failure or rerun occurred in this service fixture. These observations do not
cover the open adoption sharing gate above, physical humans, large-corpus load,
timing-side-channel certification, replacement/move or a new indexer/model.

The app Python tree matched the tested source (SHA-256
`abc06851db423139f39fd3993ab86dfab527b0a856a47f7061cc64aa055be548`).
Private service probe SHA-256:
`d042418b1fe35b773881faf2448a36e55d21c184d1d5110df9a74596c267e016`.
No model assets/provider calls/provisioning, standard/native/WSS suite repetition
or background worker were used. Test deadlines were 20 seconds/request and 180
seconds/phase child watchdog (195 seconds host); disk remained about 18 GiB.

Both issued sessions logged out (active sessions zero); own project containers,
volumes and networks verified zero, protected receipt/credentials removed,
controller/children reaped, no profiles/bridges used. PM received explicit release
before source-only reporting. Later documentation-only heads do not relabel this
runtime evidence as a new execution. Independent COMMENT remains required.
