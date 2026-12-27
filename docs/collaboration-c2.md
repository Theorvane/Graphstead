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

## Evidence

Scaffold only. Source, unit/browser/real-service checks and exact-head independent
COMMENT review are pending. PR stays draft; no production readiness is claimed.
