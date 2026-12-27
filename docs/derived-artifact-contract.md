# Issue 36: local derived publication; adoption deferred

Base: fetched dev `d446e965db43a79ef5a06f067e56c74a38d8ea84`.
Verified merged PR34, PR37, PR39 and RFC28 ancestry. Parent29/full35 stay open.
This is the implementation contract. Source/fixture checks are distinct from
real-service acceptance and independent review; no overall completion is claimed.

## Ownership and bounded scope

One backend owner: new artifact service/migration and disabled adoption entry modules,
app/main.py routes, app/migrations.py registration and dedicated SQL tests/docs.
Existing store.save remains the sole canonical writer; no new worker/indexer.
The earlier adoption-only bounded-I/O option was removed with adoption; store.save
and all canonical/CRDT behavior remain unchanged against the dev baseline.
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

## Adoption is deferred: publication-only partial delivery

Independent review [6521579652](https://github.com/Theorvane/Graphstead/pull/42#pullrequestreview-6521579652)
positively reproduced P1 restricted-source disclosure through canonical adoption
at466216f. Ordinary source-read/target-write permission, nonce/diff/phrase and
default-off configuration do not authorize a wider target audience or continuing
source-policy loss. Public-source runtime cases never certified that boundary.

**No adoption is available.** Direct service preview/confirm and both HTTP routes
unconditionally return unavailable404 for authenticated valid requests, regardless
of DERIVED_ARTIFACTS_ENABLED. Existing authentication/Origin/CSRF still reject
unauthenticated/invalid HTTP callers. Disabled routes do not parse adoption bodies,
issue tokens/diffs, look up or consume prior intents, call the canonical writer,
write S3/history/jobs, or return old apply receipts. Concurrent requests and old
pending/consumed tokens cannot bypass deferral. There is no alternate environment
flag or callable legacy implementation to enable it. Existing reserved tables are
retained additively; their records are inert, not grants.

Create, append, replace, move, human-confirmation UI and all adoption execution are
deferred until a separately scoped/approved sharing design exists. That design
must define effective source/target/parent audience containment or explicitly
approved declassification, transitive/group/mixed-source policy, sharing-impact
preview disclosure, atomic current-revision/policy enforcement, renewed confirmation,
and behavior when source or target ACLs change later. A canonical copy otherwise
follows ordinary target ACL rather than continuing derived-view intersection.
No fixed phrase/boolean/token alone can substitute for those policies or attest
physical human presence. Nothing here broadens a sharing policy.

Real PostgreSQL negative regressions construct source-readable editors, viewers
excluded from source chains, broader writable targets/parents, group and mixed
source audiences. Direct service and production HTTP entry paths deny create/
append/confirmation for both publication-flag values, including persisted pending/
consumed former intents and concurrent callers. Exact pre/post canonical rows,
S3 fixtures, history, jobs and intent/rate rows must remain unchanged. HTTP uses
production routes/middleware with real SQL and no lifespan; it is ASGI coverage,
not a new real S3/TLS fixture. Existing publication/read live intersection remains.
Issue36 and parent29 remain open; publication is only a partial delivery.

## API and default-off activation

`DERIVED_ARTIFACTS_ENABLED` is absent/off by default; publication/read routes return
unavailable unless a separately authorized fixture explicitly opts in; adoption
routes remain unconditionally unavailable even then. No checked-in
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
- POST `/api/knowledge/adoptions/preview` and `/confirm`: unavailable404 after
  existing auth/CSRF guards, independent of the publication flag. No token, diff,
  result replay, or canonical effect is available.

Every route retains existing session, exact Origin/CSRF, no-store and buffered
policy barriers. SQL lock/statement deadlines are three/fifteen seconds with
sanitized busy503; bounded loops are not claimed as native cancellation. Any
future diff contract must make BOM/no-final-newline and exact resulting
UTF-8 bytes reviewable; no such adoption endpoint is delivered now.

## Acceptance gates

Dedicated real PostgreSQL publication tests cover DAG/cycles/diamonds, cross-tenant/
token narrowing, hidden-source noninterference, policy/source changes during
publication, immutable versions, concurrent publication retry, targeted invalidation
and literal injection text. Six deferral methods exercise source-readable editors
and broader targets, direct/HTTP denial, old intent records and concurrent requests
with exact unchanged canonical/S3-fixture/history/job snapshots. SQL/ASGI fixtures
are not actual S3/TLS service acceptance. Exact-head CI and independent
Code Reviewer COMMENT through PM are required; material fixes need re-review.
One bounded real-service fixture needs an explicit PM slot grant first. No model
cache or provider is necessary for deterministic publication/denial cases.

## Exact runtime evidence and limits

The following is **historical pre-deferral evidence**, not adoption safety or
current-head runtime acceptance. Review6521579652 independently reproduced unsafe
restricted-source disclosure despite these public-source checks. No new runtime
reservation/rerun was granted for the deferral; M3 owns the sole slot.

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
cover restricted-source declassification, physical humans, large-corpus load,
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

## P1 remediation and review status

Following the exact466216f review, adoption execution and nonce/preview/confirm
implementation were removed, not extended with an invented sharing policy. Both
direct entry functions and HTTP paths are unconditional unavailable404, independent
of the publication flag. Historical intents remain inert, including consumed
receipts; no result replay or canonical operation is available. The canonical
store extension used only by adoption was removed. Publication/read security
behavior is unchanged and remains separately default off.

Post-remediation local full checks pass117Python tests with four explicit Linux-
only skips on Mac, plus source/boundary/Markdown/C1interop/compile/whitespace and
nonmutating quality/frontend build checks. Current adoption tests prove denial,
not the removed apply semantics. Fresh exact-head CI and SAME-reviewer re-review
through PM are required; keep draft. Issue36/29 adoption criteria remain open
pending separately approved sharing/audience/future-ACL design and new acceptance.
