# C2 anchored source transactions for future block adapters

Tracking #25; #46 remains separately blocked. Base:
`80d2fecf58fd55434753106c523359b593a8bf5f` (approved dev with merged lifecycle).
Before implementation, the branch reconciled newly approved dev
`d993eb2c7292504085600b44746050fbbbebff24`; its A2 mock-only/default-off files
are inherited unchanged and never executed through a provider/runtime here.
This is a source-transaction primitive milestone, not a rich-editor binding or
application composition. Default-off and all identity/persistence/presence gates
remain unchanged.

## Audit and file ownership

PR48 row editing serializes an active Crepe slice, preserves LF changes with
`MD.applyLf`, and patches an absolute source range. Continuous editing does the
same for a rich segment, shifts later segments locally and rebuilds segments on
external raw changes. Neither provides a proved rich transaction-to-source
offset map. Whole-row movement permutes text while preserving source seams; it
is not a native identity-preserving CRDT move.

Do not attach an XML/ProseMirror Yjs document or replace stale whole Markdown.
C1's canonical roots remain plain `body` and `title` Y.Text. Rich editing needs
independently verified source mapping, structural dependencies and renderer
lifecycle/selection proof before either renderer is bound.

Owned matrix: existing `frontend/adapters/web/collaboration-source.ts`, new
`frontend/adapters/web/collaboration-block-transactions.ts`, dedicated
`tests/collaboration-client.mjs`, this document. No shared editor-internal
reservation is required: blocks.tsx, block-session.ts, continuous-blocks.tsx,
workspace/shell, backend, PR44/52/A2, themes/vendor, dependencies and shared
harnesses remain untouched. The merged lifecycle implementation is untouched.

## Transaction contract

Patches are disjoint scalar-safe UTF-16 edits against one immutable source
projection. Validate the whole batch before mutation, then apply descending
offsets in one local-origin Yjs transaction and one local undo unit. Relative
anchors retain edited/read ranges across unrelated remote changes; expected
source verifies that touched ranges and declared read dependencies still match.
Any conflict rejects the entire plan without partial source/history mutation.
Structural/formatting operations must declare the source context they read.

`SourceReplica.editBatch(edits, field = "body")` accepts up to 128 patches
against the same pre-edit string, validates every range and insertion before
mutation, sorts without changing caller input, and commits descending offsets in
one standalone local-origin Yjs transaction. `title` batches target only the
existing title root; server title/source policy remains authoritative. Overlap,
duplicate starts, malformed scalar boundaries, reversed/fractional/out-of-range
offsets and unpaired surrogate insertions throw before applying patches. Adjacent
ranges are allowed. Empty or byte-identical patches do not create CRDT identities
or phantom undo entries. Legacy `SourceSlice.apply` retains successful no-op
semantics while propagating a declined transaction-listener conflict.

`AnchoredSourceTransaction(replica, edits, readRanges = [])` captures immutable
insertions, expected source and relative start/end anchors. It supports at most
128 explicit read guards as well as 128 patches. `apply()` resolves anchors in
the current body, verifies all edit/read ranges, rejects collapsed/overlapping
rebased patches, then calls the atomic batch. Plans are single-use, including
failed/no-op plans. `false` means no patches from that plan were committed; it
is not an authorization, durability or sync-state signal. Disposed replicas are
rejected. A Yjs beforeTransaction listener can reenter before commit; the batch
checks that its projection still matches before applying offsets, and declines
instead of overwriting that listener's source change.

These are canonical UTF-16 source offsets, not ProseMirror positions or normalized
textarea LF offsets. Scalar-safe does not mean grapheme-aware, and no Unicode,
line-ending or Markdown normalization is performed. Call standalone batches
outside an existing host-owned Yjs transaction to obtain an independent local
undo unit. Yjs transactions do not roll back arbitrary observer exceptions; an
unexpected host observer error must enter recovery rather than be called a
successful no-op or rollback.

Boundary insertions are conservative: peer text arriving at a captured insertion
point or range boundary can make its expected range conflict. Insertions that
depend on a block's continued existence must include a read guard for that block;
a bare relative point alone is not a block-existence assertion. Likewise,
formatting/structural transforms must declare every source range their decision
read. The helper cannot infer this dependency set from arbitrary rich content.
Unrelated changes outside declared dependencies rebase, including disjoint edits
within the same block. Concurrent operations applied before either peer observes
the other merge through Yjs; these local read checks are not a distributed CAS
or serializable semantic transaction. Markdown semantics under unseen concurrent
formatting still require separate mapping/conflict evidence.

This API will accept actual source edits, not infer rich intent from serialized
Markdown. A later renderer mapping adapter must produce those edits and prove its
read set. No app mount, queue composition, rich renderer control, new wire,
presence or identity grant is included. PR48 authenticated user/workspace fields
still do not independently establish the complete verified offline/lifecycle
contract. No adoption receipt or caller identity assertion is used.

## Acceptance and limits

Draft [PR #58](https://github.com/Theorvane/Graphstead/pull/58) records exact-head
checks and CI. Dedicated tests cover scalar/range validation and capacity,
all-or-nothing rejection, atomic local undo/redo, relative rebasing, concurrent
replicas, read-set conflict/deletion, collapsed point anchors, no-op/repeated
application, input immutability, replica disposal and reentrant transaction
listeners. Source-only constructs and original BOM/frontmatter/CRLF/Unicode bytes
are compared directly; existing renderer source/row tests remain unchanged.
No editor UI changed, so no new integrated/browser/visual claim is made.

Independent exact-head COMMENT, full rich-step mapping, semantic structural
transforms/native identity-preserving block moves, renderer lifecycle/selection,
application identity/persistence, awareness and actual WSS remain incomplete.
No runtime/model/Docker build, provider/live calls, approval, merge, enablement
or deployment. Task-only generated test caches must be removed. #25/#46 stay open.

## Review correction: admission origin and peer-preserving undo

[COMMENT 6524696730](https://github.com/Theorvane/Graphstead/pull/58#pullrequestreview-6524696730)
found P2 [discussion_r5069307068](https://github.com/Theorvane/Graphstead/pull/58#discussion_r5069307068)
at `904b7cbade36e7b88236c8289d99a7460b85e9fc`. The raw-string guard declined
stale offsets, but admission already used localOrigin. Yjs folds a peer merge
inside beforeTransaction into that outer transaction, so a rejected plan could
still capture the peer change in local undo. The earlier direct-string reentry
test did not establish origin/history isolation.

Admission now starts with the untracked remote origin. A temporary public
beforeTransaction listener identifies whether the batch owns a newly started
transaction; nested calls cannot promote a host-owned transaction. Inside the
owned callback, attribution stays remote and the batch declines if Yjs reports
remote integration, changed types/deletions, disposal or a changed projection.
This also catches title-only and net-identical body updates, not just changed
visible body text. Only a pristine owned transaction is promoted to localOrigin
immediately before its own writes. The listener is removed in finally. No private
Yjs transaction field or stack clearing is used.

beforeTransaction therefore describes admission, not the final successful local
origin; consumers must use final update/transaction events for attribution.
Actual remote updates remain integrated and observable with remoteOrigin and do
not enter the session's outbound local queue. A declined batch makes no own patch
or local undo entry. Existing local undo/redo items remain intact. A later fresh
plan may commit against the updated source; no automatic stale retry is added.
Observer-phase peer merges after a valid commit are separate remote transactions
and preserve the valid batch's own undo unit.

Nine new deterministic tests cover the exact peer-merge rejection, retained
legitimate undo/redo, title/net-identical updates, a valid batch plus observer-phase
remote merge, read-set failure before admission, nested host-origin controls,
outbound queue exclusion and changed-origin reentry. A test-only in-memory
local-admission mutation reproduces the original peer-erasing undo and fails the
same zero-pollution assertion. The original reviewed helper failed the first
three regressions; the fixed helper passes them without dropping remote updates
or discarding history. No mutation control is shipped or written into tracked
production source. Same-reviewer exact-head COMMENT remains required; all partial
C2/default-off and identity/persistence/presence/WSS gates remain unchanged.

## Real Chromium verification

`tests/collaboration-source-browser.mjs` bundles the real
`collaboration-source.ts`, `collaboration-block-transactions.ts`,
`collaboration-codec.ts` and `collaboration-lifecycle.ts` modules into a temporary
loopback HTTP scratch directory and drives headless Chromium. It passes 56 checks
across five scenarios (12 lossless Markdown slice/codec/undo checks, 13
peer-preserving/undo-isolation checks, 12 microtask/macrotask lifecycle-fence
checks, 8 two-page-context convergence checks and 4 fresh-state/missing-Playwright
checks), plus four environment, one zero-page-error and two teardown checks.
Coverage includes BOM/CRLF/combining-Unicode/CJK/Korean/frontmatter/wikilink/
unsupported-Markdown slice fidelity and byte hashes, zero whole-note overwrite,
reentrant peer admission with retained local undo/redo and no local-origin
promotion, title/net-identical/read-set/observer/host-owned transaction controls,
stale-generation stop/replace/revocation/factory-reentry/cleanup-failure fences,
two independent browser contexts exchanging encoded Yjs updates (including
same-point insertion and local-only undo), fresh post-reload state snapshots, and
a missing-Playwright child run using an absent path inside the parent's private
scratch directory that exits nonzero with no leftover temp dirs or browser
processes; partial or probe runs fail closed unless the exact expected check
counts are published. No production `frontend/` change was required.

Tracking note: GitHub reports `#25` closed as completed on
`2026-12-28T21:59:54Z`, while `#46` remains open. This verification does not
establish the remaining server-derived identity/session-context lifecycle
contract, live WSS/backend real-service acceptance, complete rich-block source
mapping/renderer lifecycle, or C3 operational enablement gates; those outstanding
gates still require maintainer tracking in the appropriate open issue or
follow-up. `#46` remains open for the server-side awareness protocol, explicit
opt-in consent UX, viewer policy, non-persistence proof and separate security
review. No live backend, Docker, provider/model call, approval, merge, enablement
or deployment was performed, and all C2 flags remain default-OFF.
