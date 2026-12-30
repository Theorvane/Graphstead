# RFC: Authorized Ephemeral Awareness Contract (Editor-Only, Default-ON Opt-Out, Default-OFF Gate)

Tracking: [Awareness #46](https://github.com/Theorvane/Graphstead/issues/46)
(parent [C2 #25](https://github.com/Theorvane/Graphstead/issues/25), closed).
Base: `52f634ff97b01484ca1e63d6e7695cc05e9dc840` (`origin/dev`, after PR #78).
Status: **Backend contract and pure in-memory implementation, per-user opt-out
Settings UI/API and persisted preference migration 35 (PR #87), the
default-OFF WebSocket adapter mounted at
`/api/notes/{note_id}/awareness/ws` (PR #93), and Stage 2 default-OFF backend
enablement wiring (`AWARENESS_ENABLED=1` env gate, single workspace selector
contract, and nginx WebSocket proxy location; section 8) are implemented; the
deployment gate remains strictly default-OFF.** C2 `#25` is **CLOSED**; `#46`
remains **OPEN** for live transport enablement. C1 WebSocket transport
(`app/collaboration_transport.py`) is untouched and continues to reject
awareness frames. Live WSS/browser/multi-worker acceptance, independent
security review, and owner enablement remain separate gates. Section 7
reconciles the earlier shared per-frame `POLICY_LOCK` wording with the shipped
default-OFF worker-thread revalidation design.

## Ratified Owner Policy Decision (Item 1814 e24282)

- **Visibility scope:** Display name + cursor are visible **only** to users who
  have live **edit permission on the exact same document**. Viewers,
  unauthorized users, and cross-document callers receive zero participant
  handles, zero display names, zero cursors, and zero counts.
- **Consent UX / default:** **Default ON** when C2 awareness is enabled for the
  deployment/document. An explicit per-user setting opts out (turns OFF) and
  immediately hides and purges that user's presence across tabs/documents,
  blocking subsequent publishes until re-enabled.
- **Deployment gate:** The deployment/transport-level C1/C2 awareness flag stays
  strictly default-OFF (`AwarenessConfig.enabled = False`) until separately
  enabled and WSS-integrated. Nothing activates by default.

### Implemented in this PR

- `app/collaboration_awareness.py`: editor-only publish/read/subscribe/fanout;
  opt-out default-ON per-user preference; live revocation purge across all tabs;
  bounded safe `display_name` validation (trimmed non-empty UTF-8, max 64 chars
  / 128 bytes, no `@`, no ASCII/C1 control characters or newlines, no zero-width
  or bidi format characters, never auto-populated from email/user ID/session
  token/IP); opaque per-document handle preservation.
- `docs/collaboration-awareness-rfc.md`: this policy contract.
- `tests/test_collaboration_awareness.py`: unit, negative, adversarial, and
  map-reclamation coverage.

### Follow-up after PR #77 merges (explicitly NOT in this PR)

- **Settings UI toggle** for the per-user opt-out preference (shipped in PR #87).
- **Persistent preference migration** to store the opt-out setting safely
  (migration 35 shipped in PR #87).
- **C1/WSS integration**: transport-level awareness flag wiring and bounded send
  timeouts (shipped in PR #93 as a default-OFF WebSocket adapter with
  worker-thread revalidation; see section 7), plus live enablement review.
- **Live browser/desktop acceptance** for multi-tab, revocation, opt-out, and
  390px/desktop flows.
- **Frontend feature guard / SyncState wiring** (currently still default-OFF and
  excluded; `frontend/contracts/collaboration-outbox.ts` and
  `frontend/application/collaboration-outbox-service.ts` remain untouched).
- `app/collaboration_transport.py`, `app/migrations.py`,
  `frontend/presentation/workspace.tsx`, `frontend/contracts/wiki.ts`, and
  `i18n` are owned by active PR #77 and are untouched here.

## Scope and Strict Exclusions

Owned files (100% disjoint from PR #77):

- `app/collaboration_awareness.py` — pure, default-OFF deployment-gated,
  zero-persistence wire validator and in-memory TTL registry.
- `docs/collaboration-awareness-rfc.md` — this protocol and security contract.
- `tests/test_collaboration_awareness.py` — deterministic unit, negative, and
  adversarial tests.

Explicitly untouched and excluded:

- `app/collaboration_transport.py` (C1 still rejects `type: "awareness"` with
  `invalid_message`).
- `app/access.py`, `app/store.py`, `app/main.py`, `app/infra/storage.py`,
  `app/collaboration_store.py`, `app/migrations.py`, `migrations`,
  `frontend/presentation/workspace.tsx`, `frontend/contracts/wiki.ts`, `i18n`
  (PR #77 owns those files), and `frontend/application/collaboration-feature-guard.ts`.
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
  "display_name": "Alice",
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
| `display_name` | Optional on `active` only; original untrimmed input rejected for C0/C1 controls, tabs, CR/LF, and Unicode U+2028/U+2029 before trimming normal ASCII spaces; trimmed non-empty UTF-8 string, `<= 64` chars and `<= 128` UTF-8 bytes, no `@`, no zero-width or bidi format characters | `invalid_message` |
| Extra keys | Any unlisted key (e.g., `user_id`, `email`, `handle`, `color`, `role`, `meta`) | `invalid_message` |

Clients can **never** supply or influence their own handle, color, role, user ID,
session ID, IP address, or arbitrary JSON attributes. `display_name` is a
bounded, server-validated profile field only; it is never auto-populated with
email, user ID, session token, or IP unless explicitly supplied as a clean
non-PII name.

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
- `display_name`: omitted by default (`None`), or the bounded validated name
  explicitly supplied through the server-validated profile/frame. It is never
  auto-filled from account or session identifiers.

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
      "display_name": "Alice",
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

## 2. Editor-Only Visibility, Default-ON Opt-Out, and Deployment Gate

| Gate | Default | Behavior |
| --- | --- | --- |
| Deployment feature flag (`AwarenessConfig.enabled`) | `False` | `opt_in`, `set_opt_out(False)`, `subscribe`, `publish`, `read_snapshot`, and `fanout_snapshot` fail closed with `awareness_disabled`. Cleanup/purge methods always succeed. |
| Per-user awareness preference | `opted_in=True`, `opt_out=False` once enabled | No explicit opt-in call is required; publishing works by default. Preference is keyed per `(tenant_id, user_id)`. `set_opt_out(actor, True)` or `opt_out(actor)` records `opt_out=True` (`opted_in=False`), immediately purges all active presence, subscriptions, and rate buckets for that user across all tabs/documents, and rejects subsequent publishes with `consent_required` until re-enabled via `opt_in`/`set_opt_out(False)`. |
| Editor publish | Required | Only `role in ("owner", "editor")` with live `can_write=True` may publish. Any viewer, downgraded editor, or unauthorized caller fails closed with `forbidden_viewer` and purges stale presence across all tabs for that user on the document. Even a buggy callback returning `role="viewer"` with `can_write=True` is denied. |
| Editor read/fanout | Required | Only `role in ("owner", "editor")` with live `can_read=True` and `can_write=True` may `subscribe`, `read_snapshot`, receive publish fanout, or receive `fanout_snapshot`. Viewers are always denied (`forbidden_viewer`) and evicted from fanout; they receive zero handles, display names, cursors, or counts. There is no viewer-read override flag. |
| Bounded display name | Optional | Validated server-side as described in section 1; invalid/blank/oversized/control/zero-width names fail with `invalid_message`. |

Viewers cannot opt in, publish, subscribe, read snapshots, or receive fanout
deliveries. Cross-document actors are never routed into another document's room
and are evicted if passed explicitly as recipients.

## 3. Live Document-Authorization Exposure Barrier

Every `opt_in`, `subscribe`, `publish`, `read_snapshot`, and per-recipient
`fanout` invokes the injected live `authorizer(AuthorizationRequest) -> AuthorizationDecision`
callback **before** touching room state, preference checks, quotas, or epoch
comparisons:

1. **Zero hidden-note participant discovery**: unauthorized callers receive an
   identical detached `AwarenessError("unauthorized")` whether the note has
   active participants, is at room capacity, has a different epoch, or does not
   exist. Viewers receive `forbidden_viewer` with zero names, cursors, handles,
   or counts.
2. **Detached sanitized errors**: ordinary `Exception` instances raised by the
   policy callback are caught and re-raised as `AwarenessError("unauthorized") from None`
   (`__cause__ is None`, `__suppress_context__ is True`), stripping all DB/SQL,
   driver, path, note title, or principal strings.
3. **`BaseException` preservation**: non-`Exception` `BaseException` subclasses
   (such as `KeyboardInterrupt`, `SystemExit`, `GeneratorExit`) are never caught
   and propagate intact.
4. **Live participant re-verification & revocation generation fence**:
   `read_snapshot`, `fanout_snapshot`, `publish`, and `subscribe` re-verify
   active participants against live edit authorization. Confirmed document-level
   denial/downgrade immediately purges all tabs for that user on the document;
   an inactive/revoked session is evicted at session scope (matching `on_logout`)
   without dropping a valid sibling session's presence or subscription. The
   caller/recipients are re-checked if a concurrent revocation incremented the
   registry's revocation generation mid-flight. Ordinary policy callback errors
   are raised outside the `except` block so both `__cause__` and `__context__`
   are `None`, while `BaseException` (such as `KeyboardInterrupt`/`SystemExit`)
   propagates intact.
5. **Monotonic `access_version` floor**: `on_access_version_bump(new_version)`
   raises monotonic version floors so stale cached authorization decisions with
   `access_version < floor` fail closed as `unauthorized`.
6. **Immediate opt-out purge**: `opt_out` increments the revocation generation,
   records the per-user opt-out preference, and removes every active entry,
   subscription, and rate bucket for that user across tabs/documents in the
   tenant.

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
checks. Rate checks run only after live authorization and opt-out preference
checks succeed so unauthorized or opted-out callers cannot probe document
activity.

### 4.2 Bounded Monotonic TTL Expiry

- Injectable monotonic clock (`clock: Callable[[], float] = time.monotonic`).
- Bounded TTL: default `30.0s`, allowed range `1.0s..60.0s`.
- Strict expiry boundary: an entry is expired when `now >= expires_at`.
- Expired entries, retired `_doc_seq` keys, and stale sliding-window rate buckets
  are pruned on every operation and via `purge_expired()`, preventing unbounded
  memory growth.

### 4.3 Immediate Revocation Cleanup Across Multi-Tab Sessions

| Trigger | Method | Immediate Effect |
| --- | --- | --- |
| User setting OFF (opt-out) | `opt_out(actor)` / `set_opt_out(actor, True)` | Records `opt_out=True`, purges all multi-tab entries, subscriptions, and rate buckets for that user across documents, and blocks publishes with `consent_required` until re-enabled. |
| User setting ON (opt-in) | `opt_in(actor, display_name=...)` / `set_opt_out(actor, False)` | Records `opted_in=True`, `opt_out=False`, preserving or updating the bounded display name. |
| Single tab/socket disconnect | `on_disconnect(connection_id)` | Purges only that connection's entry, subscription, and connection rate bucket; sibling tabs remain active. |
| Session logout | `on_logout(user_id, session_id)` | Purges all multi-tab entries and subscriptions for `(user_id, session_id)` across all documents; per-user preference persists. |
| Password change / reset | `on_password_change(user_id)` | Purges all sessions, multi-tab entries, and subscriptions for `user_id` across all documents; per-user preference persists. |
| Grant/membership/note revocation | `on_access_revoked(...)` | Purges all matching entries and subscriptions for the revoked scope. |
| Document epoch reset/change | `on_epoch_changed(...)` | Purges all entries, subscriptions, and rate buckets for the superseded epoch. |
| Global/scoped `access_version` bump | `on_access_version_bump(v, reauthorize=...)` | Raises monotonic version floor; default `reauthorize=False` immediately purges all stale entries/subscriptions; `reauthorize=True` re-evaluates live editor auth and purges any revoked/downgraded entries. |

`purge_all()` clears every internal state map (all 12 maps including preferences,
entries, subscribers, document sequences, rate buckets, and scoped version
floors). Expiry and revocation reclaim their scoped maps as covered by the
tests.

## 5. Zero-Persistence Guarantee

- `PERSISTENCE_MODE == "ephemeral_memory_only"`.
- `app/collaboration_awareness.py` uses pure Python standard library primitives
  only (no imports of database drivers, storage SDKs, filesystem/OS APIs,
  FastAPI, or loggers).
- `EphemeralAwarenessRegistry` explicitly rejects `pickle` serialization
  (`__getstate__` and `__reduce__` raise `TypeError`).
- Awareness live state is never written to PostgreSQL, S3, Neo4j, Redis, disk,
  version history, search indexes, backups, or application logs. The per-user
  opt-out preference is persisted only in `user_awareness_preferences`
  (migration 35, PR #87); persisting it does not enable live transport.

## 6. Verification Scope and Remaining Blockers

`tests/test_collaboration_awareness.py` provides deterministic unit, negative,
and adversarial verification without Docker, live WebSockets, databases, or
external providers. It covers editor-only display name + cursor visibility,
viewer denial with zero discovery, cross-document isolation, default-ON
behavior, opt-out purge/block/re-enable, bounded display name rejection,
editor-to-viewer downgrade purge across tabs, default-OFF deployment failure,
detached policy errors, and all-12-map reclamation. Unit tests are contract
evidence only and do not substitute for live WebSocket/DB/browser acceptance.

The default-OFF WebSocket adapter in `app/collaboration_awareness_ws.py` (PR #93)
and its `tests/test_collaboration_awareness_ws.py` tests are in-process contract
evidence only; they do not substitute for live acceptance.

Remaining blockers before `#46` can enable live awareness (`#25` is **CLOSED**):

- **#46**: live WSS/TLS and reverse-proxy handshake acceptance, browser/desktop
  multi-tab acceptance (opt-out, revocation, reconnect, password change, and
  390px/desktop flows), multi-worker deployment acceptance, frontend
  feature-guard/SyncState integration, independent security review, and explicit
  owner enablement. Per-user opt-out Settings UI/API and persisted preference
  migration 35 shipped in PR #87; the default-OFF WebSocket adapter shipped in
  PR #93; the deployment gate stays default-OFF until all of these gates are
  satisfied.

## 7. Shipped Default-OFF WebSocket Adapter and POLICY_LOCK Reconciliation

PR #93 ships `app/collaboration_awareness_ws.py`, mounted at
`/api/notes/{note_id}/awareness/ws`, with `app/collaboration_transport.py`
untouched. The deployment flag remains strictly default-OFF and reads the same
live `AWARENESS_ENABLED` gate as settings GET/PUT (section 8). While OFF, every
connection closes with `4403` before acceptance, no state is registered, and no
awareness frame is sent. Enabling the flag also requires resolving the live
acceptance gates in section 6, including multi-worker behavior (the in-memory
registry and reconciliation are process-local with no cross-worker broadcast).

The adapter deliberately does not hold a shared per-frame `POLICY_LOCK` across
frame I/O; this supersedes the earlier per-frame `POLICY_LOCK` wording while
preserving the security requirement that no frame is written without final live
authorization and freshness checks:

- All live database/authorization reads use ordinary read-only queries in worker
  threads (`asyncio.to_thread`), never on the asyncio event loop, and never
  acquire `POLICY_LOCK` or open a mutation transaction.
- `POLICY_LOCK` remains strictly for short SQL-only policy reads/writes
  (including settings preference commits and canonical write transactions); it
  is never held across awaited socket sends, frame waits, or worker-thread calls.
- At the send boundary, after acquiring the per-connection send lock,
  `_send_frame` revalidates live deployment, connection/publisher activity, and
  current session/editor/epoch/opt-out state in a worker thread outside
  `POLICY_LOCK`. It then takes the in-memory registry lock to enforce live
  handle, epoch/version, room-sequence, and per-connection
  `subscription_epoch` guards before writing within the bounded send timeout.
  Prepared snapshots filter out purged handles, queued upserts are dropped if
  the publisher entry or handle is no longer live or the subscription epoch is
  stale, and a replaced subscription cannot accept old-epoch frames.

## 8. Stage 2 Default-OFF Enablement Wiring (#46)

### 8.1 Deployment environment gate (`AWARENESS_ENABLED`)

Live awareness is controlled by the process environment flag
`AWARENESS_ENABLED`, read dynamically on every check by
`app/awareness_api.py:deployment_enabled()`. It is strictly default-OFF: only
the exact literal string `1` enables live awareness. Unset, empty, `0`, `true`,
`yes`, `2`, whitespace-padded values, or any other value keep it disabled.
`GET /api/settings/awareness` and `PUT /api/settings/awareness` call the checker
per request and return `{deployment_enabled, opt_out, scope: "editors_only"}`.
The WebSocket adapter delegates its live deployment callback to the same
checker. This gate is independent of `COLLABORATION_ENABLED`. When OFF, the
WebSocket endpoint closes with code `4403` before acceptance: no `101`
switching handshake, no registration, no database query, and no awareness
frame. Persisting `opt_out` remains possible while OFF and migration 35 is
unchanged.

### 8.2 Workspace selector and live authorization contract

The browser connects to
`wss://<current-host>/api/notes/{note_id}/awareness/ws?workspace=<uuid>` with
subprotocol `graphstead-awareness-v1`. The server requires exactly one
canonical lowercase UUID workspace selector, supplied through either the
`?workspace=<uuid>` query parameter or the `X-Workspace-Id` header. Missing
selectors, both selectors at once, duplicate query or header selectors, extra
query parameters, non-canonical/invalid UUIDs, and empty values close with
`1008` before acceptance and without revealing note existence.

After selector validation, `LiveAwarenessGate` requires the live
`__Host-wiki` session, exact `Origin` and `Host`, and checks
`note.workspace_id == selected workspace_id` (excluding deleted notes) even for
direct `note_shares` grants before evaluating live read and write permissions,
document epoch, and opt-out state. The same workspace equality check is applied
in `resolve`, `check_connection`, and `authorize`; there is no default-membership
fallback. Send-boundary revalidation, epoch/sequence checks, and running live
policy reads in worker threads outside `POLICY_LOCK` remain in place.

### 8.3 nginx WebSocket proxy location

`nginx.conf` includes, inside the TLS server beside the Voice A transcribe
location and before the generic `location /`, an exact regex location for
`^/api/notes/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/awareness/ws$`.
It proxies to `http://app:8000` with HTTP/1.1, forwards `Upgrade` and
`Connection "upgrade"`, preserves `Host`, `Origin`, `Cookie`,
`Sec-WebSocket-Protocol`, `X-Forwarded-Proto`, and `X-Real-IP`, disables
buffering, uses a 75s read timeout, and keeps access logging off. The Voice A
transcribe location and the global 5m request-body limit are preserved.

### 8.4 Deployment topology limitation

This implementation explicitly supports only one application replica with one
Uvicorn worker. The awareness registry, TTL state, room sequences, and
subscription/opt-out reconciliation are process-local. Multi-worker or
multi-replica activation is **blocked** until a reviewed shared TTL registry and
Redis pub/sub ordering for room events, opt-out, and revocation across
processes exist, with partition and two-worker acceptance tests. Sticky routing
alone is insufficient because it misses other tabs/workers.

### 8.5 Remaining gates before flipping `AWARENESS_ENABLED=1`

Even after this backend wiring, live awareness remains OFF until:

- Frontend overlay/socket wiring (awareness contracts, WebSocket adapter,
  presence/cursor overlay, settings refresh, opt-out broadcast invalidation,
  feature guard, and ephemeral-only state) is implemented and reviewed.
- Live TLS/WSS acceptance through nginx is exercised with synthetic sessions
  for handshake/protocol, desktop and 390px browser flows, multi-tab opt-out,
  revocation, reconnect, epoch reset, oversized/invalid frames, and expiry.
- Single-replica/single-worker deployment procedure is approved, or shared
  multi-worker infrastructure from section 8.4 is delivered and tested.
- Independent security review and explicit owner enablement are recorded.
  Flipping the environment variable is an explicit operator action, never a
  default.
