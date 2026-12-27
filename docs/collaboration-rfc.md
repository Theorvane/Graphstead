# RFC: durable collaborative Markdown source synchronization

Status: architecture proposal with experimental C1 implementation in this PR;
see [the implemented protocol](collaboration-protocol.md) for current behavior,
checks and remaining gates. C2 browser binding and production enablement are absent.
Owner: sjungwon03. Tracking: [C1 #24](https://github.com/Theorvane/Graphstead/issues/24),
related [workspace #22](https://github.com/Theorvane/Graphstead/issues/22),
dependent [C2 #25](https://github.com/Theorvane/Graphstead/issues/25).
Primary sources and package metadata checked on 2026-12-27.

## Baseline and protected work

Repository: public `Theorvane/Graphstead`, GitHub ID `1509705956`. Audit base is
fetched dev `84562d77ee89d5955bd43a3314e2f652e918600b`. Fetched main is
`1f5315157074bee2835aa8a3b8cce6bf06b8c053`. Neither tip contains the other:
dev has PR #19 Signal Magenta Pink v2; main has PR #21's 12-character owner
password minimum and the previous release/README history. This branch reconciles
main into dev, preserving both. These inherited main changes are not C1 editor
implementation and must not be confused with M1 PR #23.

M1 owns the workspace composition/presentation shell, CSS, locale and browser
tests. C1 does not modify those features or mutate PR #23. C2 waits for M1
coordination. No company/private sources, live installation, real notes, provider
calls, production migrations, merge or deployment are in scope.

This is not literal zero changed-path overlap with PR #23: 14 paths overlap in
the PR diffs because both reconcile inherited main README/assets and owner
password code/tests/docs, including the small 16-to-12 setup-field change in
`frontend/presentation/workspace.tsx`. C1 leaves M1's application edits untouched;
the inherited baseline overlap must remain visible in review and integration.

## Audit of the current application

| Path | Actual behavior and consequence |
| --- | --- |
| `frontend/package.json`, lock | Crepe 7.26.1, React 19.3.1, strict TypeScript, esbuild; no Yjs, y-prosemirror or collab provider installed. Crepe is based on Milkdown/ProseMirror; the present editor is not one full-document ProseMirror state. |
| `frontend/presentation/blocks.tsx` | `SliceEditor` mounts a Crepe instance for an active supported slice, uses `preserveSource`, excludes unsupported features and reconstructs that slice through `MD.applyLf`. `unsafe` keeps wiki links and unsupported constructs in source editing. Existing `wikiFlushBlock` and raw slice replacement assume a local raw string. |
| `frontend/domain/markdown.ts`, `document.ts`, `block-session.ts` | Canonical raw source plus ranges; preserve untouched slices, BOM and original line endings. Replacing this with parsed rich-text serialization would violate that contract. |
| `frontend/presentation/workspace.tsx`, `application/workspace-service.ts`, `adapters/web/http-client.ts` | Explicit whole-note HTTP save, current revision, dirty/selection/save conflict guards; session cookie, CSRF and default workspace HTTP adapter. No shared CRDT or durable offline queue. |
| `app/main.py` | `current` resolves live session/user and workspace header; `write_guard` checks exact Origin and CSRF. PUT and DELETE use `save` with a revision. HTTP Host/security middleware and `PolicyBoundary` do not protect WebSockets automatically. |
| `app/store.py` | `save` validates title, bounds Markdown to 256 KiB, takes policy then note lock, checks expected revision, writes a unique immutable S3 Markdown object before metadata, increments revision, inserts `versions` and upserts durable `jobs`. Failed DB commits may orphan an object but do not point at a missing object. |
| `app/access.py`, `domain/access.py`, `workspace_migration.py` | Live workspace membership, roles, group/note grants and ancestor intersections; owners have workspace override, editors write visible notes, viewers read only. Session/token/content/policy triggers serialize with `POLICY_LOCK` and bump global policy version. HTTP exposure holds a shared gate through bounded send. This global lock is a correctness baseline, not a high-throughput claim. |
| `app/read_service.py`, `worker.py` | Authorization filters candidates before ranking and final exposure. Durable jobs materialize current revision to pgvector and Neo4j; stale derived revisions are hidden. UUIDs are identity, duplicate titles allowed, explicit wiki IDs exact, ambiguous visible titles unresolved. |
| `migrations.py`, `owner_setup.py`, password CLI | Sequenced additive migrations and ownership/password/session invalidation exist. C1 must reuse their live DB boundaries and preserve all existing IDs, revisions and immutable history. |

## Decision and evidence

Choose Yjs browser shared text with **pycrdt/Yrs in the existing Python FastAPI
service**, behind a custom versioned authenticated protocol. Do not choose archived
`y-py`; do not introduce a Node service for C1. This is a compatibility and
operational-complexity decision, conditional on executable cross-language tests,
not a measured performance win. Lock exact versions only when C1 implementation
validates Python 3.12, Docker architecture and Yjs update interoperability.

| Candidate | Current primary evidence | Fit and costs |
| --- | --- | --- |
| Yjs + pycrdt + FastAPI | [Yjs updates](https://docs.yjs.dev/api/document-updates) support state vectors and idempotent/commutative binary updates. [pycrdt](https://y-crdt.github.io/pycrdt/) binds Rust Yrs; [API](https://y-crdt.github.io/pycrdt/api_reference/) exposes `Doc.apply_update`, `get_state`, `get_update`, `Text`. [FastAPI](https://fastapi.tiangolo.com/advanced/websockets/) supports WebSocket dependencies, cookies and disconnect handling. | Reuses server policy/storage transactions and existing Python service; native extension/wheel compatibility and bounded decode CPU need tests. Custom durable transport, revocation and schema validation remain our responsibility. |
| Yjs + y-py | [Official ypy repository](https://github.com/y-crdt/ypy) is archived/read-only since 2025-04-22. | Reject for a new maintained implementation, even though older examples use it. |
| Hocuspocus Node | [Configuration](https://tiptap.dev/docs/hocuspocus/server/configuration) and [hooks](https://tiptap.dev/docs/hocuspocus/server/hooks) document authentication, read-only connection handling and persistence hooks; current v4 includes pre-auth queue limits. | Good Yjs ecosystem fit, Node 22 compatible. Adds a service, dependency tree, cross-service authorization/revocation and transactional persistence coordination. Debounced persistence hooks alone do not establish commit-before-ack. Retain as fallback if pycrdt interoperability fails. |
| Loro | [Official tutorial](https://loro.dev/docs/tutorial/loro_doc) includes text, movable lists, snapshots, import/export and history; [sync documentation](https://loro.dev/docs/tutorial/sync) describes its own update protocol. | Useful structured collaboration; different wire format and binding work. No demonstrated drop-in fit with this slice-based Crepe editor. Do not infer missing support from documentation absence. |
| Automerge | [Official documentation](https://automerge.org/docs/hello/) covers offline merging, history, repo networking/storage and ProseMirror bindings. | Viable alternative, including maintained ProseMirror options; different schema/sync/persistence ecosystem. Would still require source-text preservation and all Graphstead authorization boundaries. |

[Milkdown's official collaboration guide](https://github.com/Milkdown/website/blob/main/docs/guide/collaborative-editing.md)
documents Yjs, y-protocols and y-prosemirror integration. Registry metadata for
`@milkdown/plugin-collab@7.26.1` matches Crepe's Milkdown versions and declares
those peers. This establishes an available ecosystem, **not** lossless compatibility
with this application's active-slice lifecycle. C2 must prototype source binding;
do not attach a whole-document XML binding and serialize the note on updates.

Registry snapshots, not browser transfer sizes or resident memory:

| Package | Observed version | Distribution size evidence |
| --- | --- | --- |
| [Yjs metadata](https://registry.npmjs.org/yjs/latest) | 13.6.33 | 2,308,376 unpacked bytes, Node >=16; transitive lib0 excluded |
| [Milkdown collab metadata](https://registry.npmjs.org/@milkdown%2fplugin-collab/7.26.1) | 7.26.1 | 75,956 unpacked bytes, peers/transitives excluded |
| [pycrdt metadata](https://pypi.org/pypi/pycrdt/json) | 0.14.13 | Python >=3.11; CPython 3.11 abi3 Linux x86-64 wheel 1,121,579 compressed bytes; macOS universal wheel 2,009,447. abi3 wheel tag, not absence of cp312-tagged files, determines 3.12 compatibility. Requires anyio >=4.14,<5, compatible with current 4.16 lock. |
| [Hocuspocus server metadata](https://registry.npmjs.org/@hocuspocus%2fserver/latest) | 4.11.0 | 868,406 unpacked bytes, Node >=22, peers/transitives and process memory excluded |
| [Loro metadata](https://registry.npmjs.org/loro-crdt/latest) | 1.21.3 | 15,815,348 unpacked bytes, multiple build targets included |
| [Automerge metadata](https://registry.npmjs.org/@automerge%2fautomerge/latest) | 3.6.0 | 61,291,722 unpacked bytes, multiple build targets included |

These artifacts are not comparable RAM benchmarks. Before enablement record
actual bundle delta, native install/container delta, idle/active RSS, per-document
load/replay latency and concurrent socket load on the pinned build. Initial
budgets below are safety limits to test, not certified capacity.

## Canonical representation and losslessness

One CRDT document per existing note UUID and immutable epoch. Version 1 schema:
two named shared text roots, `body` and `title`, with no rich-text/XML or arbitrary
user-defined maps/subdocuments. Exact root/type validation is mandatory; untrusted
binary updates cannot smuggle stored fields outside this schema. Canonical body
remains valid UTF-8 Markdown, including U+FEFF BOM, combining sequences, CRLF/LF/CR,
frontmatter, wiki syntax, whitespace and unsupported/source-only constructs.
No NFC conversion, newline rewriting, parser roundtrip or full-document rich-text
serialization is permitted. Existing title validation remains authoritative.

Initial seeding copies exact current source once while holding note/policy locks;
it does not append a new Markdown revision or rewrite old S3 objects. Client
updates must be scalar-valid Unicode and must preserve unedited text. The binding
must test JavaScript UTF-16 offsets against pycrdt's text-index semantics using
astral characters, combining marks, BOM and mixed line endings. Stable Yjs
relative positions replace stale absolute slice offsets. C2 handles concurrent
active-slice edits through incremental local operations and rebasing; a remote
update must never trigger a whole-slice stale replacement. Unsupported constructs
remain directly editable shared source, rather than silently converted blocks.

`notes.body` and immutable S3 revisions are the canonical materialized server
view of the committed CRDT, never a client-supplied snapshot assertion. C1 first
materializes each accepted non-noop update transaction synchronously through the
existing `save` facade; no materialization lag is implied by a durable ack. Index
jobs remain asynchronous. Later batching requires a separate reviewed mapping
between acknowledged sequence and published Markdown revision.

## Persistence, locking and recovery

Additive schema proposal, separate from existing `versions`:

- `collaboration_documents`: note/workspace UUID FK, epoch UUID, protocol/schema
  version, mode, seed revision, head sequence, checkpoint sequence, checkpoint bytes,
  materialized revision, retained-byte counters and timestamps.
- `collaboration_updates`: note/epoch/sequence PK, operation UUID, actor UUID,
  binary update, payload digest and byte count, canonical revision, timestamp;
  unique note/epoch/operation UUID. Retain operation deduplication receipts even
  after payload compaction; same operation ID with different bytes is a conflict.
- Compaction/checkpoint records include codec/schema version, checksum, last
  covered sequence and reference to a verified backup range. Updates are immutable
  inserts. Only an explicit retention/compaction job may delete covered payloads.

Lock order matches existing mutations: global exclusive policy lock, note row,
collaboration row, then existing job row. Reauthenticate and authorize inside the
transaction. Load checkpoint plus bounded suffix into a fresh disposable CRDT;
never mutate shared in-memory room state before commit. Validate schema/UTF-8,
body/title size, history bytes and dependency integration. An update containing
unresolved prerequisites is not acked as a complete materialized operation; return
`resync_required` and require the client to resend a self-contained state diff
with a new operation ID. Test that integration status can actually be observed
with the pinned backend. This is an enablement gate, not an assumed API property.

Append accepted update, canonical `save`, sequence/revision mapping and durable
index job in one PostgreSQL transaction. Write S3 before its metadata reference,
as today. An S3 failure rolls back the DB update and gets no durable ack. DB
failure can leave an unreachable object for later safe garbage collection. Commit
before acknowledging or notifying peers. A no-op/retransmission returns its
original receipt and does not create a new Markdown revision. A genuine update
whose visible text is unchanged may still advance CRDT state/sequence, without
inventing a byte change in Markdown history; preserve a correct revision mapping.

Yjs update ordering is merge-independent; server sequences are ordered durable
delivery cursors, not CRDT causal clocks. Each sender has a fresh client identity
per active replica, stable local operation UUIDs and a reconnect outbox. Lost ack
after commit is handled by duplicate operation replay. Catch-up reads an atomic
head/checkpoint/suffix snapshot; clients receive a checkpoint when their cursor
predates retained log. They merge local pending operations after applying remote
catch-up, never replace their document with remote text. Poll the DB head for
cross-process delivery; notification may reduce latency but cannot be the sole
source of correctness. No reliance on a single in-memory room or sticky worker.

On crash/restart, reconstruct from the latest verified checkpoint and committed
suffix; uncommitted updates remain in clients' outboxes. Test crash windows before
commit, after commit/before ack, checkpoint commit, and notification loss.
Compaction locks the same note, creates a compatible full-state checkpoint at a
known head, verifies replay equivalence, then commits the pointer before pruning.
It must preserve identifiers/tombstones needed by offline replicas; binary update
merging alone is not Yjs garbage collection. Never reseed a live epoch from plain
Markdown. Proposed initial retained log cap is 16 MiB/note and checkpoint cap
8 MiB; when compaction cannot meet bounds, fail closed with explicit capacity
error and retain recoverable state, rather than dropping history.

Immutable Markdown `versions` remain user history. CRDT compaction cannot erase
them. Before payload pruning, retention policy must preserve deduplication and
prove an old offline client can merge from the checkpoint. Epoch reset and
client-history expiry require an explicit recovery/export UX and separate gate;
version 1 does not silently expire an offline edit.

## Protocol and HTTP coexistence

Default off. Owner opt-in POST for an existing note requires expected HTTP revision,
CSRF, live write permission and an explicit migration acknowledgement. The route
creates epoch/seed state under the same locks as HTTP saves. Opt-in is durable and
irreversible by simply disabling the environment feature flag. A read capability
response describes `http` versus `crdt-v1`, epoch and materialized revision.

All existing HTTP mutation paths, including PUT, DELETE, imports targeting an
existing ID and internal callers, must test the durable mode inside `store.save`.
A CRDT-enabled note rejects legacy body/title writes with a structured
`409 collaboration_required`; matching HTTP revision alone does not bypass this
fence. The materializer uses an internal typed capability under the same DB
transaction, never a request-controlled bypass Boolean. Deletion, restore, rename
and any future history restore need explicit versioned CRDT control commands;
until implemented they fail closed for collaborative notes. New HTTP notes and
non-enabled notes keep current optimistic revision semantics. Rolling back the
transport leaves the store fence active; an older binary unaware of the fence is
not a supported rollback. Prefer a DB-level trigger/transaction guard as defense
against such binaries, with tests and an owner-authorized emergency recovery plan.

Transport endpoint proposal: `/api/collaboration/{workspace}/{note}/ws`, one
document per socket, `graphstead-source-v1` negotiated subprotocol. It is a custom
envelope around Yjs V1 update bytes, not wire-compatible with stock y-websocket.
No room names, credentials, CSRF or private data in URL query parameters.

| Message | Fields and result |
| --- | --- |
| `hello` (first, <=5 seconds) | protocol/schema version, epoch, session CSRF from same-origin `/api/session`, known sequence/state vector; server derives user from cookie and validates route IDs. No document bytes before success. |
| `ready` / `catchup` | Authorized capability, epoch, committed head, checkpoint/diff and bounded suffix. Paginate <=64 updates or 512 KiB per batch. Client readiness requires finishing catch-up. |
| `update` | epoch, operation UUID, bounded base64 Yjs V1 bytes; reject unknown fields/types, incompatible epoch or schema. A request cannot change workspace, actor or document. |
| `ack` | operation UUID, committed sequence, canonical revision and epoch, emitted only after commit and final authorization gate. |
| `poll` / `ping` | Bounded catch-up and heartbeat; server timer rechecks session/policy even when the client sends nothing. |
| `awareness` (C2) | Validated room-local ephemeral cursor fields only; no arbitrary JSON relay. Unsupported in initial C1. |
| `error` / `close` | Stable codes: protocol mismatch, resync required, unauthorized, forbidden, capacity, rate limited, temporary storage unavailable. No SQL, token, note title or hidden existence details. |

Reject out-of-epoch offline operations visibly and preserve their local outbox for
authorized export/recovery. Malformed/unauthorized operations are never considered
synced. Authorized clients that exceed schema/size must recover from a clean
server replica and retain rejected local edits separately; do not silently discard
or endlessly replay permanently invalid updates.

## Authentication, revocation and exposure

The [browser WebSocket standard](https://websockets.spec.whatwg.org/) provides URL
and subprotocol arguments, not arbitrary application authentication headers.
Reuse Secure/HttpOnly/SameSite session cookies over same-origin WSS; require exact
configured Origin and Host at handshake, reject missing/null Origin and foreign
hosts, and revalidate cookie/session, user, workspace membership and note ancestry.
The first-frame CSRF check is required even though Origin is checked. Do not put
tokens in query strings, subprotocols or local storage. A separate trusted-header
SSO proxy does not become a Graphstead principal automatically.

HTTP middleware is insufficient: explicitly implement WS admission and final
send policy gates. Check authorization for every incoming message and every
outgoing content/ack/presence batch. Writes take the existing exclusive policy
lock and recheck immediately before mutation. Outgoing batches take a shared
policy lock, validate live session expiry with `clock_timestamp`, membership and
note permissions and hold the gate through bounded ASGI send (<=2 seconds).
No await on unbounded network I/O inside a DB transaction. Cancellation must close
the connection/transaction even if the blocking DB work finishes after cancellation.
Keep expensive decode outside the policy lock but recheck state/head inside it.

Every policy/session/password mutation already invalidates DB state/version;
subscribe to invalidation plus a <=1-second timer fallback. Reauthorize and
actively close revoked sockets; write barriers prevent any post-revocation commit
even before the kick is delivered. Membership/group/grant/ancestor changes,
logout, password reset, disabled user, expiry, note delete and workspace removal
are all tested. Downgrading to viewer removes write/presence-send immediately.
Do not disconnect all sockets on every content version bump: distinguish valid
content notifications from actual loss of access. Bytes already sent cannot be
recalled, matching the existing HTTP guarantee.

Viewers may catch up only on notes they can currently read. They cannot send
updates or presence in C1. C2 presence remains opt-in and scoped to currently
authorized document participants; decide viewer visibility explicitly rather than
exposing identities by default. Server assigns connection identity and safe color,
uses a display label only with consent and never relays email/session/role lists.
Bound cursor/selection relative positions, remove on disconnect/revoke/heartbeat
expiry (30 seconds), and do not persist awareness in PostgreSQL, S3, logs, backups,
history or search. [Yjs awareness](https://docs.yjs.dev/api/about-awareness) is
separate from document updates; source collaboration does not require it.

## Resource and operational contracts

Initial proposed admission limits: 256 KiB UTF-8 body (existing limit), validated
title bound, <=384 KiB raw update and <=512 KiB encoded frame, 16 KiB hello,
8 connections/user, 32/note, 128/process, 20 update frames/second burst 40 and
1 MiB/second/user burst 2 MiB. Rate counters aggregate by authenticated user,
not just socket; multi-process quotas need DB/shared enforcement or single-process
deployment limit. Pre-auth connections: strict global cap and five-second deadline.
Validate before decoding; configure ASGI server maximum frame size as well as
application limits. Disable WebSocket compression initially to simplify bounds.

Bound outbound batches/queues to 1 MiB/socket and never drop committed updates to
keep a slow consumer connected: close with retry/catch-up advice. DB polling
avoids unbounded room caches; cache at most a small explicitly capped number of
decoded documents, evict idle entries and replay durably. Native CRDT decode of
hostile inputs requires CPU/memory limits and isolated worker failure handling;
`asyncio.timeout` does not stop a stuck native call in a thread. An update-size
limit alone is not proof of bounded decoded memory. Enablement requires decode
adversarial tests and a bounded execution mechanism, not merely a Python timeout.

Observe counts, queue bytes, sanitized error classes, replay latency, checkpoint
size and ack latency; never log body, update bytes, cookies, CSRF or participant
identifiers. Per-user limits and room limits must not reveal hidden note existence.

Infrastructure work is a separate review. Generic NGINX Proxy Manager/NGINX must
forward Upgrade/Connection with HTTP/1.1 and support WSS idle heartbeat/timeouts;
[NGINX documentation](https://nginx.org/en/docs/http/websocket.html) explains the
hop-by-hop upgrade requirement. [Authelia integration](https://www.authelia.com/integration/proxies/nginx/)
needs upgrade-compatible authentication and trusted proxy headers; app-level
authorization remains required after an upgrade because proxy checks alone do
not revoke an established connection. Test redirects/expired SSO, Origin/Host
forwarding and timeouts in a separate synthetic proxy harness before any rollout.
No internal hostnames, paths, credentials or infrastructure edits are prescribed.

Memory/container acceptance measures app baseline plus native decoder, active
documents and socket queues; reserve headroom for existing local embeddings,
PostgreSQL/pgvector and Neo4j. Do not claim a NAS memory budget without measurement.
Backup is a consistent PostgreSQL snapshot/PITR range containing epochs,
checkpoint/log/deduplication, IDs, versions and jobs plus all referenced immutable
S3 objects. Keep object versioning and protect backups as private note data.
Restore in isolation, verify checksums and all references, replay every note to its
committed head and compare canonical Markdown bytes/revisions, then rebuild
pgvector/Neo4j from durable jobs. Backups predating a known ack imply data loss;
RPO/RTO require explicit operator acceptance. Never use derived indexes as backup.

## Phases, ownership and checks

1. **C0 (this milestone):** publish this RFC and linked phase issues; report URL,
   choice, exact files and ownership to PM before server edits. Architecture is
   proposed until the security, dependency-integration and native resource gates
   above have executable evidence.
2. **C1 server:** new collaboration protocol/domain/store/transport modules and
   focused tests; own minimal shared `app/main.py`, `app/store.py`,
   `app/migrations.py`, and dependency-lock integration only after reservation.
   Default-off opt-in, legacy write fences, committed log/checkpoint/materializer,
   active authorization/revocation, restart/catch-up and synthetic real-stack
   evidence. Do not call a protocol-only scaffold complete C1.
3. **C2 client:** after M1 PR #23 coordination and stable C1 protocol, add isolated
   Yjs source adapter, durable IndexedDB outbox, relative-position slice binding,
   source editor, consented cursors/presence and sync-state UI. Separate issue/PR.
4. **C3 enablement/operations:** reviewed opt-in migration/rollback runbook,
   native decode/resource controls, retention/restore and generic proxy harness,
   measured capacity and explicit operator authorization. No production action
   follows automatically from C1/C2 readiness.

C1 can proceed in parallel with M1 in backend new modules/tests/docs; shared
server composition, auth and schema ownership belongs to C1 only after PM
reservation. A collision holds that integration, not independent tests/design.
C2 cannot edit M1-owned files until coordinated. Full-stack acceptance uses one
PM-reserved local slot; unit/type/build work can run independently.

C1 evidence matrix: two independently seeded browser-equivalent replicas edit
different/same positions; updates commute and duplicate delivery is harmless;
reorder/missing prerequisites, large delete sets, Unicode and original raw bytes;
same operation/different bytes denied; HTTP/save versus opt-in race; concurrent
opt-ins and commits; S3/DB failure rollback; crash/restart before/after commit;
checkpoint replay and ancient client catch-up; notification loss; disconnected
viewer and revoked grant/session/password/member races; final exposure gating;
schema/epoch rejection, invalid frames, quota/backpressure and bounded memory;
history/IDs/S3 byte preservation; durable jobs/search/graph remain policy-filtered.
Test real PostgreSQL/pgvector, Neo4j and S3 locally with synthetic `.invalid`
identities and no external provider. Mocks are unit evidence only.

C2 evidence matrix: independently authenticated multi-browser/two-tab concurrent
edits, offline/reconnect with persisted outbox, refresh/crash/restart recovery,
same-slice composition/IME, undo scoped to local operations, source-only edits,
frontmatter/wiki links and Unicode; presence opt-in/revocation without identity
leaks; honest connecting/catching-up/local-pending/durable/indexing/offline/
permission-lost/error states. A durable ack and indexing completion are distinct.
Use existing magenta tokens, light/dark at 1440px and 390px, keyboard/focus and
current locale. Offline local storage is a cache, keyed by account/workspace/
note/epoch, bounded with explicit persistence consent and purge/export policy;
logout/revocation must not later replay another account's edits. BroadcastChannel
can coordinate tabs, but correctness cannot depend on an elected tab staying alive.

Run `make setup`, `make check`, `make build`, scoped non-mutating Biome checks and
coordinated `make acceptance` plus workspace-access and collaboration suites at
recorded actual SHAs. Capture failures/unrun checks honestly. Independent Code
Reviewer COMMENT must cover the final head; material fixes require re-review.
Keep draft until coverage is complete. No formal author approval, merge,
deployment or permission to migrate existing systems is implied.
