# RFC: Authorized Ephemeral Awareness Contract (Default-OFF)

Tracking: [Awareness #46](https://github.com/Theorvane/Graphstead/issues/46)
(parent [C2 #25](https://github.com/Theorvane/Graphstead/issues/25)).
Base: `a8a29d1b04987e40b9c29844588aee843c806187` (`origin/dev`, including merged
PR #65 offline outbox & sync-state contract).
Status: **Contract & pure in-memory implementation only; default-OFF and unmounted.**
Both `#46` and `#25` remain **OPEN**. C1 WebSocket transport
(`app/collaboration_transport.py`) is untouched and continues to reject awareness
frames. Live WebSocket integration, C2 browser UI binding, security review, and
owner enablement remain separate gates.

## Scope and Strict Exclusions

Owned new files (100% disjoint from existing backend/frontend/migration modules):

- `app/collaboration_awareness.py` — pure, default-OFF, zero-persistence wire
  validator and in-memory TTL registry.
- `docs/collaboration-awareness-rfc.md` — this protocol and security contract.
- `tests/test_collaboration_awareness.py` — deterministic unit, negative, and
  adversarial tests.

Explicitly untouched and excluded:

- `app/collaboration_transport.py` (C1 still rejects `type: "awareness"` with
  `invalid_message`).
- `app/access.py`, `app/store.py`, `app/main.py`, `app/infra/storage.py`,
  `app/collaboration_store.py`, `migrations`, `frontend/`.
- Arbitrary JSON relay, stored presence, hidden-note participant discovery,
  external provider calls, production enablement, or deployment.

## 1. Exact Wire Schema and Strict Validator (`graphstead-awareness-v1`)

Protocol identifier: `graphstead-awareness-v1`, schema `version: 1`.

### 1.1 Inbound Client-to-Server Frame

Accepted only as a strict JSON object (`dict`) encoded as valid UTF-8 (no lone
surrogates) with total serialized size `<= 2048` bytes (`max_frame_bytes`,
configurable within `256..4096`), JSON nesting depth `<= 4`, no duplicate JSON
keys, no lists, and no floating-point / `NaN` / `Infinity` / `-Infinity` values.

When `state == "active"`:

```json
{
  "type": "awareness",
  "version": 1,
  "epoch": "00000000-0000-4000-8000-000000000003",
  "state": "active",
  "selection": {
    "root": "body",
    "anchor": { "kind": "item", "client": 101, "clock": 42, "assoc": -1 },
    "head": { "kind": "item", "client": 101, "clock": 48, "assoc": 0 }
  }
}
```

When `state == "clear"` (explicit presence removal):

```json
{
  "type": "awareness",
  "version": 1,
  "epoch": "00000000-0000-4000-8000-000000000003",
  "state": "clear"
}
```

Strict field allowlist and validation rules:

| Field | Rule | Rejection Code |
| --- | --- | --- |
| Raw size | UTF-8 bytes `<= max_frame_bytes` (default `2048`) | `capacity` |
| `type` | Exact literal string `"awareness"` | `invalid_message` |
| `version` | Strict `int` (not `bool`); must equal `1` | `invalid_message` / `protocol_mismatch` |
| `epoch` | Canonical 36-char UUID; must match active document epoch | `invalid_message` / `epoch_changed` |
| `state` | Exact literal `"active"` or `"clear"` | `invalid_message` |
| `selection` | Optional (`null` or object) when `state == "active"`; forbidden when `state == "clear"` | `invalid_message` |
| `selection.root` | Exact literal `"body"` or `"title"` (matches C1 canonical roots) | `invalid_message` |
| `anchor` / `head` | Exact keys `{"kind","client","clock","assoc"}` for `kind == "item"`, or `{"kind","assoc"}` for `kind in ("start","end")` | `invalid_message` |
| `client` | Strict `int` (not `bool`), `0 <= client <= (1 << 53) - 1` | `invalid_message` |
| `clock` | Strict `int` (not `bool`), `0 <= clock <= 0x7FFFFFFF` | `invalid_message` |
| `assoc` | Strict `int` (not `bool`), strictly `-1` or `0` | `invalid_message` |
| Extra keys | Any unlisted key (e.g., `user_id`, `email`, `handle`, `color`, `role`, `meta`) | `invalid_message` |

Clients can **never** supply or influence their own handle, color, role, user ID,
session ID, IP address, or arbitrary JSON attributes.

### 1.2 Server-Assigned Opaque Identity & Outbound Frames

On a connection's first active publish within a `(tenant_id, workspace_id, note_id, epoch)`
room, the server assigns:

- `handle`: `"ah_" + secrets.token_hex(16)` (128 bits CSPRNG). Generated fresh
  per `(document_key, connection_id)` so handles are statistically non-linkable
  across documents, across sessions, across tabs, and across reconnects.
- `color`: selected from the fixed safe palette
  `("coral", "amber", "teal", "cobalt", "plum", "olive", "crimson", "slate")`
  via SHA-256 of the opaque `handle` alone — never derived from user ID, email,
  session, or IP.
- `display_label`: omitted by default (`None`). Attached only when explicitly
  consented during server-side `opt_in(..., share_display_label=True)` and
  validated (`1..32` printable non-control characters, no `@` / email pattern).

Outbound snapshot frame (`read_snapshot` / `fanout_snapshot`):

```json
{
  "type": "awareness_snapshot",
  "version": 1,
  "epoch": "00000000-0000-4000-8000-000000000003",
  "seq": 4,
  "participants": [
    {
      "handle": "ah_...",
      "color": "teal",
      "selection": {
        "root": "body",
        "anchor": { "kind": "item", "client": 101, "clock": 42, "assoc": -1 },
        "head": { "kind": "item", "client": 101, "clock": 48, "assoc": 0 }
      },
      "ttl_remaining_ms": 29500
    }
  ]
}
```

Outbound delta event (`publish` fanout):

- Upsert: `{"type": "awareness_event", "version": 1, "epoch": "...", "seq": 5, "action": "upsert", "participant": {...}}`
- Remove: `{"type": "awareness_event", "version": 1, "epoch": "...", "seq": 6, "action": "remove", "handle": "ah_..."}`

Outbound payloads **never** include `user_id`, `tenant_id`, `workspace_id`,
`note_id`, `email`, `session_id`, `connection_id`, IP address, role, or
`access_version`.

## 2. Default-OFF, Opt-In Consent, and Viewer RBAC

| Gate | Default | Behavior |
| --- | --- | --- |
| Feature flag (`AwarenessConfig.enabled`) | `False` | `opt_in`, `subscribe`, `publish`, `read_snapshot`, `fanout_snapshot` fail closed with `awareness_disabled`. Cleanup/purge methods always succeed. |
| Per-session/per-document opt-in | Required before publish | Keyed by `(tenant_id, workspace_id, note_id, epoch, user_id, session_id)`. Missing consent fails closed with `consent_required`. Consent does not carry across documents, epochs, or new login sessions. |
| Viewer publish | Forbidden | Any `role == "viewer"` or `can_write == False` fails closed with `forbidden_viewer` and purges any stale entry/consent for that user on the document. Even if a buggy callback returned `role="viewer"` with `can_write=True`, publish is still denied. |
| Viewer read (`viewer_can_read_presence`) | `False` | Conservative fail-closed default: viewers cannot read presence unless explicitly enabled by configuration; even when enabled, viewers still cannot opt in or publish. |

## 3. Live Document-Authorization Exposure Barrier

Every `opt_in`, `subscribe`, `publish`, `read_snapshot`, and per-recipient
`fanout` invokes the injected live `authorizer(AuthorizationRequest) -> AuthorizationDecision`
callback **before** touching room state, quotas, or epoch comparisons:

1. **Zero hidden-note participant discovery**: unauthorized callers receive an
   identical detached `AwarenessError("unauthorized")` whether the note has
   active participants, is at room capacity, has a different epoch, or does not
   exist.
2. **Detached sanitized errors**: ordinary `Exception` instances raised by the
   policy callback are caught and re-raised as `AwarenessError("unauthorized") from None`
   (`__cause__ is None`, `__suppress_context__ is True`), stripping all DB/SQL,
   driver, path, note title, or principal strings.
3. **`BaseException` preservation**: non-`Exception` `BaseException` subclasses
   (such as `KeyboardInterrupt`, `SystemExit`, `GeneratorExit`) are never caught
   and propagate intact.
4. **Live participant re-verification & revocation generation fence**:
   `read_snapshot` and `fanout_snapshot` re-verify active participants against
   live publish authorization (immediately purging revoked or downgraded
   publishers) and re-check the caller/recipients if a concurrent revocation
   incremented the registry's revocation generation mid-flight.
5. **Monotonic `access_version` floor**: `on_access_version_bump(new_version)`
   raises monotonic version floors so stale cached authorization decisions with
   `access_version < floor` fail closed as `unauthorized`.

## 4. Quotas, Monotonic TTL Expiry, and Immediate Revocation Cleanup

### 4.1 Multi-Scope Quotas & Frame-Rate Caps

All caps are strictly validated positive integers (`AwarenessConfig`):

| Dimension | Default Cap | Error Code |
| --- | --- | --- |
| Active participants per document | `16` | `capacity` |
| Active connections per user per document (multi-tab) | `4` | `capacity` |
| Active participants per user (across documents in tenant) | `4` | `capacity` |
| Active participants per tenant | `64` | `capacity` |
| Frame rate per connection | `10` / `1.0s` | `rate_limited` |
| Frame rate per user | `20` / `1.0s` | `rate_limited` |
| Frame rate per document | `60` / `1.0s` | `rate_limited` |
| Frame rate per tenant | `200` / `1.0s` | `rate_limited` |

Updating an already-active connection replaces its entry in place without
consuming an additional participant slot. Expired entries are purged before cap
checks. Rate checks run only after live authorization succeeds so unauthorized
callers cannot probe document activity.

### 4.2 Bounded Monotonic TTL Expiry

- Injectable monotonic clock (`clock: Callable[[], float] = time.monotonic`).
- Bounded TTL: default `30.0s`, allowed range `1.0s..60.0s`.
- Strict expiry boundary: an entry is expired when `now >= expires_at`.
- Expired entries and stale sliding-window rate buckets are pruned on every
  operation and via `purge_expired()`, preventing unbounded memory growth.

### 4.3 Immediate Revocation Cleanup Across Multi-Tab Sessions

| Trigger | Method | Immediate Effect |
| --- | --- | --- |
| Single tab/socket disconnect | `on_disconnect(connection_id)` | Purges only that connection's entry, subscription, and connection rate bucket; sibling tabs remain active. |
| Session logout | `on_logout(user_id, session_id)` | Purges all multi-tab entries, subscriptions, and consents for `(user_id, session_id)` across all documents. |
| Password change / reset | `on_password_change(user_id)` | Purges all sessions, multi-tab entries, subscriptions, and consents for `user_id` across all documents. |
| Grant/membership/note revocation | `on_access_revoked(...)` | Purges all matching entries, subscriptions, and consents for the revoked scope. |
| Document epoch reset/change | `on_epoch_changed(...)` | Purges all entries, subscriptions, and consents for the superseded epoch. |
| Global/scoped `access_version` bump | `on_access_version_bump(v, reauthorize=...)` | Raises monotonic version floor; default `reauthorize=False` immediately purges all stale entries/subscriptions/consents; `reauthorize=True` re-evaluates live auth and purges any revoked/downgraded entries and unverified consents. |

## 5. Zero-Persistence Guarantee

- `PERSISTENCE_MODE == "ephemeral_memory_only"`.
- `app/collaboration_awareness.py` uses pure Python standard library primitives
  only (no imports of database drivers, storage SDKs, filesystem/OS APIs,
  FastAPI, or loggers).
- `EphemeralAwarenessRegistry` explicitly rejects `pickle` serialization
  (`__getstate__` and `__reduce__` raise `TypeError`).
- Awareness state is never written to PostgreSQL, S3, Neo4j, Redis, disk,
  version history, search indexes, backups, or application logs.

## 6. Verification Scope and Remaining Blockers

`tests/test_collaboration_awareness.py` provides deterministic unit, negative,
and adversarial verification without Docker, live WebSockets, databases, or
external providers. Unit tests are contract evidence only and do not substitute
for live WebSocket/DB/browser acceptance.

Remaining blockers before `#46` or `#25` can close or enable:

- **#46**: independent security review of this contract, explicit WSS adapter
  wiring in a separately scoped PR (preserving C1's per-frame shared `POLICY_LOCK`
  gate and bounded send timeouts), explicit opt-in consent UX, viewer visibility
  product sign-off, and multi-tab / revoke / password-change live-stack acceptance.
- **#25**: C2 browser relative-position editor binding, real multi-browser
  IndexedDB/WSS acceptance, and C3 operational enablement authorization.
