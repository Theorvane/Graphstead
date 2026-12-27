# C2 lifecycle handoff follow-up

Issue #25; awareness remains separately blocked in #46. Audit base:
`e58f058440d20ebdbf804ef7adcdca7a9a482129` (fetched dev, including merged PR48).
This follow-up adds an unmounted lifecycle primitive, not application/offline
enablement. PR52 and PR54 work is excluded.

## Owned files and observable deliverable

Only `frontend/contracts/collaboration-lifecycle.ts`,
`frontend/application/collaboration-lifecycle.ts`, dedicated
`tests/collaboration-client.mjs` and this document are in scope. No packages,
shared harnesses, workspace/renderers, shell/theme/vendor, backend, migration or
C1 protocol edits. PR48's two block renderers and source/history behavior remain
unchanged.

The coordinator will detach visible state and close/invalidate old handles
synchronously, wait for their purge before presenting replacements, cancel
pending activation and generation-fence late completions. Stale handles are
invalidated rather than mounted. Logout/revoke/password/account switch and cleanup
failure permanently stop that coordinator. Deferred-promise tests must show no
stale mount, no replacement before purge, and no reopening after a terminal event.
The local generation is cancellation state, never authenticated identity or a
server policy epoch. The primitive owns no identity, socket or storage; future
trusted composition injects already-authorized handles.

## Current identity audit and remaining contract

PR48 changed the earlier C2 audit: `GET /api/session` and login now return a
server-derived `user.id`, selected `workspace_id` and role alongside CSRF.
They resolve the authenticated user through `current()`; this is a stronger
identity source than display names/member lists, and must not be described as
CSRF-only at this base. No private AccessScope/session row is exposed by this
follow-up, and no endpoint is called against a live installation.

These fields alone do not establish a complete offline/lifecycle authorization
contract. Before any persisted application queue can compose, independently
verify same-origin session response handling, selected-workspace binding,
account-switch/session-expiry/password/revoke invalidation, current document
permission on read/replay/export, cross-tab purge, fail-closed storage errors and
race-safe reauthorization. The transport's writable hint is not authority.
No caller-supplied account strings, adoption receipts, cookie hashes, display
names or branded TypeScript objects may serve as proof. A future separately
reviewed contract must specify whether a non-secret server session-context
generation is needed to distinguish account/session replacement without exposing
credentials. This follow-up neither invents one nor treats its local generation
as one.

Persistence remains absent from `connectCollaboration` and disabled in app
composition. This lifecycle helper must not turn a proposed identity schema into
an activation grant. C1 still rejects awareness; no participant/cursor or protocol
workaround is included. Rich-block mapping and real-service acceptance remain
separate incomplete gates. Source of truth stays server canonical Y.Text source.

## Checks and limits

Scaffold: implementation, strict checks, exact-head CI and independent review are
pending. No runtime/model slot, provider/model/live calls, full-stack fixture,
approval, merge, enablement or deployment is authorized. Parent #25 stays open.
