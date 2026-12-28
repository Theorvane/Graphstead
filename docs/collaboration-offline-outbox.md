# C2 persistent offline outbox, honest sync-state and multi-tab leases

Tracking [C2 #25](https://github.com/Theorvane/Graphstead/issues/25);
[awareness #46](https://github.com/Theorvane/Graphstead/issues/46) remains
separately blocked and strictly excluded. Base:
`d1f05efa9c50e346b8fc67ac269ce8ac2b91cfc5` (`origin/dev`, including merged
PR #57 lifecycle handoffs and PR #58 anchored source transactions).

This milestone adds unmounted, default-OFF offline outbox, honest sync-state,
multi-tab flush lease coordination and feature-guard primitives. It does not
mount persistence into the application shell, enable collaboration by default,
modify backend Python services or relax any C1/C2/C3 security gates.

## Owned files and explicit exclusions

Owned files:

- `frontend/contracts/collaboration-outbox.ts`
- `frontend/application/collaboration-feature-guard.ts`
- `frontend/application/collaboration-sync-state.ts`
- `frontend/application/collaboration-outbox-service.ts`
- `frontend/adapters/web/collaboration-outbox.ts` (additive exports; preserves `IndexedDbOutbox`)
- `frontend/adapters/web/collaboration-tabs.ts` (additive exports; preserves `watchCollaborationInvalidation`)
- `tests/collaboration-client.mjs`
- `docs/collaboration-offline-outbox.md`

Explicitly untouched and excluded: `app/`, `frontend/presentation/workspace.tsx`,
existing `frontend/contracts/collaboration.ts`, CSS, migrations,
`frontend/package-lock.json`, PR #57 lifecycle coordinator and PR #58 anchored
source transaction modules.

## Contracts and invariants

### 1. Persistent offline outbox port and storage adapters

`OutboxStoragePort` separates pure application outbox logic from browser storage.
`IndexedDbOutboxStorage` (backed by `"graphstead-source-outbox-v1"`) and
`InMemoryOutboxStorage` (deterministic unit-test fake sharing `InMemoryOutboxStore`)
both enforce `validateOutboxRecord` and double-gated `OfflineAuthorization` checks:

- **Lossless payloads**: operations carry exact base64-encoded binary update bytes
  plus verified `payloadBytes`. No Markdown parsing, UTF-8/NFC normalization or
  newline rewriting occurs.
- **Per-note ordering and scope binding**: every entry must bind to `scope.note`
  and `scope.epoch` with strictly ascending `clientSeq` and `nextClientSeq > max(clientSeq)`.
  Out-of-order, cross-note, stale-epoch or corrupted records fail closed.
- **Idempotency keys**: every operation carries a UUID `operationId`. Re-enqueueing
  an identical `(operationId, payload)` is deduplicated; reusing an `operationId`
  with different bytes is rejected as a conflict. Bounded acknowledgement receipts
  reject conflicting receipts and never regress cursors.
- **Atomic flush/ack and crash recovery**: `OfflineOutboxCoordinator.flush()`
  persists `in_flight` state before invoking transport, then commits removal plus
  receipt before advancing sync state. On simulated crash/reload, `restore()`
  returns crashed `in_flight` entries to `pending` in exact `clientSeq` order
  with their original `operationId` for idempotent replay.
- **Bounded capacity and fail-closed revocation**: per-operation (384 KiB),
  per-record (2 MiB / 128 entries) and aggregate database (8 MiB) caps fail closed.
  Consent withdrawal or authorization denial purges all records for `scope.account`.

### 2. Honest sync-state reducer

`reduceSyncState` in `frontend/application/collaboration-sync-state.ts` explicitly
distinguishes all seven lifecycle states:

| State | Meaning |
| --- | --- |
| `local_pending` | Online with unacknowledged local operations queued or in flight |
| `durable_committed` | Zero pending/rejected operations and server durable commit recorded (never implies search indexing completion) |
| `indexing` | Server explicitly reported active indexing at or beyond `canonicalRevision` |
| `offline` | Network disconnected; pending edits remain local and unacknowledged |
| `reconnecting` | Reconnection/catch-up in progress |
| `permission_lost` | Terminal revocation/logout/consent loss; readable state redacted, no reopen |
| `failed` | Explicit failure (rejected operation, stale epoch, or storage error) requiring recovery |

Rejected operations remain explicitly retained in `rejectedOperations` and
persisted storage until authorized user export/acknowledgement. Reconnecting
never drops rejected operations or claims `durable_committed`. Newer server
`canonicalRevision` and `canonicalSnapshot` values are strictly monotonic and
cannot be overwritten by rejected or stale local operations.

### 3. Bounded multi-tab coordination with safe no-op fallback

`BrowserMultiTabCoordinator` implements `MultiTabCoordinationPort`:

- **Single-leader flush lease**: acquires an exclusive non-blocking Web Lock
  (`ifAvailable: true`) with a bounded TTL (`50ms`–`30000ms`) and monotonic
  `fencingToken`. Peer tabs observing `held_by_peer` skip duplicate flushes.
  If a leader stalls past its lease TTL, the lease expires and its stale fencing
  check prevents mutating storage or continuing sends after handoff.
- **Opaque invalidation broadcast**: broadcasts only `{ type, reason, senderId, seq }`
  over `BroadcastChannel` — never note body/title, scopes, identities or credentials.
- **Safe no-op fallback**: when `navigator.locks` and/or `BroadcastChannel` are
  absent, the adapter reports its honest `mode` (`web-locks-and-broadcast`,
  `web-locks-only`, `broadcast-only`, or `noop-fallback`) and degrades safely to
  a local in-process mutex without throwing.

### 4. Explicit default-OFF feature guard and `#46` awareness exclusion

`createCollaborationFeatureGuard` defaults `offlineOutboxEnabled: false`,
`multiTabLeaseEnabled: false`, and `awarenessEnabled: false`.

- Any attempt to pass a truthy `awarenessEnabled` at runtime throws immediately.
- `canPublishAwareness` and `OfflineOutboxCoordinator.publishAwareness()` fail
  closed (`awareness_blocked`) for every role.
- Viewers (`role: "viewer"`) cannot enqueue writes or publish presence even when
  `offlineOutboxEnabled` is explicitly enabled and even if `writable: true` was
  erroneously supplied.

## Verification boundaries and remaining blockers

Dedicated unit, negative and test-only in-memory mutation-control tests live in
`tests/collaboration-client.mjs` and run without Docker or live backend services.
Fake storage, fake `IDBFactory`, fake Web Locks and fake `BroadcastChannel` hubs
provide deterministic unit evidence only; they are not real browser IndexedDB/Web
Locks integration or live PostgreSQL/Neo4j/S3/WSS acceptance.

Remaining blockers before `#25` or `#46` can close or enable in production:

- **#25**: verified server-derived account/workspace/session-context lifecycle
  contract, real browser multi-tab/IndexedDB + live WSS acceptance, rich-block
  transaction mapping, and C3 operational enablement review.
- **#46**: server-side awareness protocol, explicit opt-in consent UX, viewer
  visibility policy, non-persistence proof and separate security review.
