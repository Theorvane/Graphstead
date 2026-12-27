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

Draft [PR #57](https://github.com/Theorvane/Graphstead/pull/57) supplies the
following independently testable primitive; it does not mount it anywhere.

`CollaborationLifecycle<Handle>` accepts cleanup handles and a synchronous
presentation sink. `replace(start)` immediately detaches current state, closes
transport and invokes `invalidate()` before yielding. Only after prior cleanup
and cancelled-producer settlement does it call `start()`. The returned pending
producer supplies `ready` and `cancel()`. A late success for an older local
generation is closed/invalidated and awaited, never presented. Handles already
retired cannot be reused. Expected rejection of a cancelled producer does not
poison a valid replacement; rejection of the current producer is terminal and
cancels that producer.

`stop()` is the common host hook for logout, revoked access, password/session
invalidation, workspace/account switch and unmount. It hides state, cancels the
pending producer and starts redaction synchronously, then awaits all known
cleanup, including late handles. It is terminal; there is no reset/reopen method.
The host must create a new coordinator only after a separately verified new
context. Cleanup/cancellation/presentation failures remain fail closed, with
sanitized errors and no new factory invocation. Close failures still invoke
invalidation. Gates are installed before calling presentation/cancellation ports,
so synchronous reentrant host callbacks cannot bypass purge ordering.

These ports are obligations, not implementations: `close()` must stop transport
and listeners synchronously; `invalidate()` must redact before its first await;
`cancel()` must stop pending work and ensure `ready` settles. If a producer ignores
cancellation and never settles, teardown/replacement stays pending with visible
state removed. This primitive has no platform timer or ability to kill arbitrary
host work; future trusted composition must provide bounded cancellation and must
not treat a pending/rejected teardown as a completed purge. A factory that throws
before returning its producer must clean its own partially created resources.
Presentation sinks must actually remove the host view; the coordinator clearing
`current` cannot erase arbitrary external references or already-delivered bytes.

The identity contract needs evidence for each boundary before persistence:

| Boundary | Current fact / remaining requirement |
| --- | --- |
| Authenticated account | PR48 returns `user.id` from the session principal; client `SessionInfo` still makes user optional, so missing/malformed identity must fail closed. No adapter/identity issuer is added here. |
| Selected workspace | Session response includes selected workspace/role; verify requested header, response and note capability stay bound across asynchronous switches. A role is not document permission. |
| Session replacement | No reviewed C2 session-context generation/lifecycle contract is established here. Local handoff generations are not server grants. |
| Offline source access | Existing outbox requires fresh trusted authorization and consent; current response fields do not independently authorize delayed read/replay/export. |
| Invalidation | Prove logout, revoke, password/session expiry, workspace/account switch and all-tab purge against the real host/server. This helper provides ordering only. |

Focused tests use deferred promises rather than timing sleeps. They verify
synchronous hide/redaction; replacement blocked by purge; late producer
quarantine; rapid replacement and terminal cancellation; failed close/purge/
cancel/presentation; reentrant callbacks; idempotent stop; retired-handle denial;
and the real C2 session's source/title/undo redaction while an injected purge is
pending. Mock cleanup/authorization ports are unit evidence, not real IndexedDB
or authenticated server integration. Existing source/CRDT tests continue to run.

Strict checks, full-source checks/build and hosted CI are recorded at exact PR
heads in the PR. No renderer changed, so no new UI/browser capture is claimed.
Independent exact-head COMMENT, real lifecycle/identity integration, cross-tab
host wiring and real-service tests remain separate gates. No runtime/model slot,
provider/model/live calls, full-stack fixture, approval, merge, enablement or
deployment is authorized. Parent #25 stays open.

## Factory reentry review correction

[Independent COMMENT 6524465543](https://github.com/Theorvane/Graphstead/pull/57#pullrequestreview-6524465543)
found P2 [discussion_r5069107755](https://github.com/Theorvane/Graphstead/pull/57#discussion_r5069107755)
at `b198aefec9c3644a7c1825367bc3f4299e6511f3`: the first implementation
registered pending work after calling `start()`. A synchronous stop/replace
inside that factory therefore missed the producer and could report teardown or
present the next handle before its ready/purge settled. The previous passing
13 lifecycle tests did not cover that factory boundary.

The coordinator now installs a pending slot and unresolved completion gate before
invoking the factory. A cancellation request made before the returned hook exists
is remembered and invoked exactly once after return. The slot is not reinstalled
after reentry. Its completion follows readiness and late-handle cleanup, without
waiting on the reentrant teardown barrier that depends on it; this avoids an
internal promise cycle. Synchronous factory throws reject the owned gate and
queued handoffs rather than leaving them unresolved. Rejected readiness and
deferred cancellation failure remain fail closed; late handles are still retired
and purged before deferred failure is reported. Factories continue to own cleanup
of resources they create before throwing without returning a producer.

Six new deterministic tests cover synchronous factory stop/replace with deferred
ready/purge, exact-once cancellation/close/invalidation, synchronous throws after
reentry, rejected readiness, and deferred cancellation failure. A test-only
in-memory mutation deliberately moves registration back after `start()` and
reproduces premature teardown/replacement. The same ordering regressions failed
against the original reviewed helper and pass with the owned gate. No tracked
source is rewritten by the control, and it is never included in the renderer.

This fixes local ordering only. Cancellation/purge ports must settle and must
not introduce their own promise cycle by awaiting a lifecycle operation that
depends on them. The helper cannot kill arbitrary host work. Identity, persisted
app composition, awareness, actual WSS/services and runtime integration remain
unproved and disabled as described above. Same-reviewer exact-head COMMENT is
required after this material correction; no approval or enablement is implied.
