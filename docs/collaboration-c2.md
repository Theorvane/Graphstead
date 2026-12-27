# C2 source binding delivery and integration gates

Tracking: #25. Base: `ea579f26f2da23ccce1c85ea8ca8954c704d5d48`.
This phase supplies isolated source-text binding, transport and bounded outbox
primitives. It does not enable collaboration, change C1 or mount in the workspace.
The HTTP editor remains the default. Presence and authenticated offline identity
are blocked dependencies, so this is not a claim of complete C2 delivery.

## Ownership and representation

PM reserved new collaboration modules, dedicated tests, this report,
`blocks.tsx`, `block-session.ts` and frontend package/lock for C2. M3 owns
workspace composition, shell styles/settings and inspector tests. Backend #36
owns server composition/storage/migrations/knowledge. Shared editor edits require
the exported handoff contract to be reviewed before M3 mounts anything.

Use exact `yjs@13.6.33` (MIT, Node >=16, registry verified 2026-12-27), matching
C1's pinned Yjs/Yrs interop. Node 22 satisfies its runtime requirement. Existing
Crepe/CodeMirror versions remain pinned. Milkdown's official collaboration plugin
binds ProseMirror XML; that is incompatible with C1's two plain-text roots
`body`/`title`. Do not install or substitute y-prosemirror or serialize the entire
note through ProseMirror. Yjs relative positions and origin-scoped UndoManager
support incremental source binding without newline/Unicode normalization.

References: [Milkdown guide](https://github.com/Milkdown/website/blob/main/docs/guide/collaborative-editing.md),
[relative positions](https://docs.yjs.dev/api/relative-positions),
[undo](https://docs.yjs.dev/api/undo-manager),
[package metadata](https://registry.npmjs.org/yjs/13.6.33).

## Required integration gates

- No persisted offline queue until a backend-authenticated stable account and
  workspace identity, live document permission and explicit storage consent are
  supplied by a trusted integration. Caller strings, display names, cookie hashes,
  adoption receipts and private server AccessScope are not proof of identity.
- Logout/revoke/password invalidation/account switch must synchronously disable
  editing, clear visible state and close sockets, then purge persisted scope in
  every tab. Storage failures fail closed. Export needs a fresh live authorized
  check; epoch conflicts never automatically reset/replay or fall back to HTTP.
- C1 rejects awareness. No avatars, cursor broadcasts or participant lists.
  Presence requires a separate backend contract/RBAC/revocation follow-up.
- Synced means catch-up complete and every local operation durably acknowledged,
  not indexed. C1 has no index completion frame; indexing is explicitly unknown.
- Full-stack acceptance requires PM slot reservation. Only synthetic fixtures may
  opt in; no provider calls, existing-system access, merge or deployment.

## Exported contract for M3

The draft is [PR #45](https://github.com/Theorvane/Graphstead/pull/45). It does not
edit or mount in `workspace.tsx`, `blocks.tsx`, `block-session.ts` or shell CSS.
Those M2 HTTP block operations, dirty saves, history and safe paste retain their
existing implementation. Source-only C2 delivery was explicitly approved as a
partial milestone; rich-block transaction mapping remains incomplete.

`connectCollaboration` returns `session`, `invalidate()` and `close()`. It fixes
the same-origin socket path/subprotocol, obtains CSRF through an injected
same-origin session reader, bounds buffered frames and retries transient closes
with capped backoff. HTTP session 401/403 or a policy socket close invalidates
visible state; epoch/schema/source rejection halts for explicit recovery.
It has **no persistence option**. Never mount it just because a note capability
says `crdt-v1`: the identity/lifecycle gates above still apply. Never use an HTTP
save as a fallback for collaborative source.

`CollaborationSourceEditor({session,status})` edits only raw source. M3 would
render it with `CollaborationSyncStatus({status})`, keep status from the session
callback, and key/unmount the entire session at any account/workspace/note/epoch
change. `invalidate()` must run synchronously before yielding on logout/revoke/
account switch, close the socket and remove the editor. `close()` only stops the
transport; it is not a privacy purge. No host lifecycle integration is included.

Relative selection anchors are captured before remote transactions and restored
after React commits the LF textarea projection. Canonical CRLF/CR/BOM/Unicode
remain unchanged outside user edits. Local origin-scoped undo, including native
history input, cannot undo peer edits. A stale composition draft remains in the
editor with Recovery required instead of replacing concurrent source or claiming
Synced. No "Merged" or index-complete event is invented from a socket state.

`IndexedDbOutbox` is an unmounted future adapter. Trusted fresh authorization and
explicit plaintext-storage consent are required before every read/write and
rechecked afterward. Scope is account/workspace/note/epoch plus a replica UUID;
one tab never replaces another tab's outbox. The host must preserve/recover the
replica UUID and reconcile abandoned-tab records before any persistence feature
is delivered. Limits are 128 pending operations, 384 KiB/operation, 1 MiB binary
checkpoint, 2 MiB serialized record, 8 MiB database aggregate. The session also
caps its in-memory pending payloads at 1 MiB and receipts at 128. Over-capacity
edits halt recoverably; no history is silently expired. IDB failure has no local
storage fallback. Revocation purges every stored replica for the account.
Cross-tab invalidation broadcasts only a generic invalidation, never source,
identity, note IDs or credentials; each tab owns its socket, without a leader.

Recovery export is programmatic and needs a fresh trusted live permission check;
no unauthenticated export button exists. A composition draft is held separately
in the editor and must be explicitly reviewed by a future authorized recovery UI.
Destroyed Yjs replicas are replaced after invalidation so current state cannot
encode old deleted source/undo structs. Already delivered bytes cannot be recalled
or securely erased from arbitrary external references/devtools.

## Incomplete gates

Presence is blocked by [#46](https://github.com/Theorvane/Graphstead/issues/46),
parent #25 remains open. The current session API returns CSRF only; workspace and
owner member lists do not prove authenticated self identity. Backend #36 does not
add that contract, and its adoption receipts are not identity or offline grants.
Persisted offline delivery therefore remains disabled, even though isolated
adapter tests inject a synthetic authorization port. C1 read-only downgrade can
leave a stale writable hint until rejection; live server authorization remains
authoritative. No backend permission/security guarantee is supplied by client UI.

Real C1 WSS/services, restart/revocation/password/logout/model-index acceptance,
real OS IME, integrated workspace visuals, rich-block binding and independent
exact-head COMMENT review are not established by component fixtures. The sole
full-stack slot belongs to #36; no stack was started for C2. No provider/model
calls, real notes, existing-system operations, approval, merge or deployment.

## Evidence and reproduction

Use Node 22 and Python 3.12; exact dependency locks install with `npm ci`.
`npm test --prefix frontend` includes dedicated C2 protocol/source/socket tests.
`make check` includes existing M2 source/row/history guards and backend units;
database opt-in and Linux-only probes remain explicit skips on this host.
`make build` includes strict frontend builds and a local Docker image, not a
runtime stack. The unmounted production web entry retains its existing bundle
dependency graph.

`node tests/collaboration-browser.mjs` uses the current `ORCA_CLI_COMMAND`, creates
its own loopback component server and isolated profiles, tests real browser input
and IndexedDB, then closes/deletes its profiles and server. C1 frames and the
authorization port in that fixture are simulated; they are not real persistence
or server security evidence. Reports/synthetic captures are written under ignored
`test-results/collaboration-c2/`. The final PR records exact tested head, results,
source hashes and reviewed capture metadata.
The [44-check component report and four captures](assets/collaboration-c2/capture-notes.md)
identify source head `aaf3b09e2bc4ce3b7c623b77a4296c77c3f0f91a` and retain
the source hashes separately from the later evidence-only commit.

Initial failures were retained in the work narrative: a unit replica test seeded
two independent initial CRDT histories (fixed to share server seed); the browser
fixture assigned different receipts to a duplicated UUID (fixed to deduplicate);
and a genuine selection regression showed native selectionchange could lag a key
event. The binding now captures actual DOM selection before remote integration
and restores it in the layout effect. Root-cwd Biome hit the repository's existing
nested-root configuration; scoped checks run from `frontend/` without changing it.

The PR stays draft. Passing source/component checks do not complete #25 or satisfy
the missing identity, presence, rich-editor and real-service gates.

## Independent review: in-flight offline authorization

[Review 6521632809](https://github.com/Theorvane/Graphstead/pull/45#pullrequestreview-6521632809)
identified P2 [discussion_r5066588316](https://github.com/Theorvane/Graphstead/pull/45#discussion_r5066588316)
at `cbce1b392e2794b24def114d86d6ddd96055c168`. The original 44 browser checks
did not cover delayed final authorization: a read could release its already-read
plaintext after awaited purge or consent withdrawal, and a write could report
stale success. The historical capture/report hashes describe that original source,
not this fix or a clean independent review.

The outbox now rechecks terminal invalidation and consent after authorization
resolves, and synchronously after the caller's final await before returning a
record or write success. No await follows the successful final read guard.
The write audit also found the database-open/cursor awaits: cursor callbacks now
check consent as well as terminal invalidation before storing, and an invalidated
write abort purges retained account records. Purge still blocks synchronously
before its first await; neither authorization nor renewed consent can unblock
that adapter. Scope keys, limits, trusted identity contracts and disabled
persistence composition are unchanged.

Ten deterministic real Chromium/IndexedDB scenarios defer the first or final
authorization of reads/writes, await purge or withdraw consent before resolving
the stale check, and also withdraw consent in the microtask between the helper's
return and the caller resuming. Thirty new assertions require rejection, no
plaintext release and no stored-record resurrection (including a retry after
consent returns). The unchanged adapter failed six scenarios before the fix;
the fixed adapter passes all 74 browser assertions (44 prior plus 30 regression
assertions). Deferred promises establish ordering; no sleep is used to create
the races. Authorization remains a fixture port, not real server identity or
revocation evidence. Same-reviewer exact-head COMMENT remains required.

The [review-fix report](assets/collaboration-c2/review-fix-verification.json)
records source head `908d588f0153d18c6abca2562e04d8cb1c7eb777`, exact source
hashes, Chromium engine versions, all ten regression outcomes and the six
pre-fix failing scenarios. It verifies that the pre-fix outbox bytes matched the
reviewed head. The prior screenshots/report are historical and do not claim
current source-hash equality after this material fix.
