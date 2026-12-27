# Issue 35: atomic index generations and native admission

Implementation starts from fetched dev
`97bf6cccf014afea7362346931dba44475e17496` (merged PR #34).
Tracking: [#35](https://github.com/Theorvane/Graphstead/issues/35), parent #29.
This is an implementation contract, not acceptance or deployment evidence.

## Single-owner scope and sequence

The A1 backend owner exclusively edits worker/store/read/migration/knowledge and
native-runtime modules and dedicated backend tests. No M2 frontend, C2, shared
frontend test or provider/connector changes are included. C1 and Jev stay off by
default. The server and its existing canonical writer remain authoritative.

First establish durable generation stage/publication/read contracts, then wire
the existing worker and scoped owner controls, then prove SQL restart/race cases
and Linux native admission/resource faults. Real-stack acceptance waits for PM's
one-slot grant. Only exact tested SHAs and actual pull_request CI count as evidence;
independent Code Reviewer COMMENT through PM precedes readiness.

## Generation boundary

A generation has a stable UUID, workspace UUID, model/config/tokenizer fingerprint,
durable lifecycle, and source manifest containing canonical note UUID, revision,
exact UTF-8 body hash, title-sensitive projection hash and tombstone. Stored policy
epochs record observations, never grants. CRDT epoch/sequence remain distinct.

The existing latest-state `jobs(note_id,wanted)` and single worker build staged
projections. Staging never marks a partial corpus as published. A policy-gated
transaction validates all current workspace sources and atomically switches the
published generation/read head with its projection data. Concurrent canonical
changes leave staging incomplete or stale until reprocessed. Queries bind to one
published generation and the exact query model fingerprint, with live authorization
before selection/ranking and the existing final buffered revocation barrier.

The previous generation may remain usable only when its exact permitted source
revisions/model inputs are current. Otherwise semantic queries are unavailable
and hybrid uses canonical lexical fallback; partial or mixed exposure is forbidden.
Rollback revalidates source/tombstone/model/workspace fences under live policy;
it must fail closed rather than expose stale or less-restricted output. Generation
and staging state survive restart, and publication failure rolls back atomically.
Canonical UUIDs, Markdown bytes/history, jobs semantics and manual data are unchanged.

## Native admission and safety evidence

Use a bounded per-container admission budget shared by parent processes/threads,
with nonblocking backpressure and OS-released leases after crash. Do not claim this
is a cluster-wide quota. Keep the credential-free offline Linux child, fixed model
manifest, CPU/address-space/output/wall limits and actual kill/reap behavior.
Synthetic tests must distinguish CPU, address-space, output, wall, concurrency and
restart effects; finite probes are not blanket native/model/capacity certification.
No model/provider call or download is implicit in source tests or migration.

## Issue 36 handoff (planning only)

Issue #36 design/contracts/test planning may proceed in isolated new documentation
while #35 owns shared schemas/store. Source publication and adoption follow a
stable #35 contract in a separate focused PR, with no concurrent shared-file edits.
Its required boundary is canonical-source/dependency liveness plus transitive live
permission intersection before payload/title/status/count/ranking/citation exposure
and the final revocation barrier. A generation ID or persisted epoch never grants
artifact access. Deterministic local fixtures do not imply LLM/entity extraction.

Adoption must show a reviewable diff and require an explicit user confirmation
bound to exact preview/source/target revisions, then reauthenticate all sources and
target write permission immediately before transactional canonical apply. C1 write
fences, conflicts, manual annotations and unsupported Markdown remain intact. No
worker auto-write, MCP write, placeholder artifact payload or generated wiki claim
is authorized by this planning note. Parent #29 remains open until its real criteria
are satisfied.
