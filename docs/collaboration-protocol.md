# Experimental C1 source protocol

Tracking: [#24](https://github.com/Theorvane/Graphstead/issues/24),
[RFC](collaboration-rfc.md), [C2 #25](https://github.com/Theorvane/Graphstead/issues/25).
This is backend infrastructure for synthetic verification. The existing browser
does not bind to this protocol, and collaboration remains disabled by default.
No existing installation, infrastructure or note is enabled/migrated by this PR.
Library choice is not license, security, capacity or production readiness evidence.

## Implemented boundary

- Additive migration 9 creates empty collaboration tables. No note IDs, Markdown,
  old revisions, owner/password policy, grants or S3 objects change at migration.
- Only an owner with live write permission may opt in an existing note, using
  `POST /api/notes/{id}/collaboration`, Origin, CSRF, exact expected `rev` and
  `consent: "enable-source-sync-v1"`. Opt-in copies current exact source into a
  new epoch under the policy/note locks, without creating a Markdown revision.
- `GET /api/notes/{id}/collaboration` requires live read permission and returns
  `mode: http` or `mode: crdt-v1`, epoch, head and materialized revision, plus
  `available`. Disabling transport leaves durable HTTP write fences in place.
- Legacy PUT, DELETE, internal saves and older binary SQL updates to enabled
  notes are fenced. The materializer has an internal identity capability and a
  transaction-local DB write guard. Request data never sets that capability.
  Rename/delete/history restore control commands are not implemented for enabled
  notes; they fail closed. Non-enabled notes retain existing HTTP behavior.
- Each accepted operation appends immutable log/receipt bytes, updates canonical
  PostgreSQL/S3 revision and durable indexing job in one DB transaction. A
  duplicate operation UUID/digest returns its original sequence/revision; the
  same UUID with different bytes fails. New no-op UUIDs consume a sequence/log
  receipt but do not create a Markdown revision. Commit precedes ack and exposure.

## Version 1 wire contract

One WSS socket/document at `/api/collaboration/{workspace}/{note}/ws`, subprotocol
`graphstead-source-v1`. No URL query parameters. Exact configured Host/Origin and
same-origin session cookie are required. A first JSON text frame must arrive in
five seconds: `{"type":"hello","protocol":1,"epoch":"UUID","csrf":"…"}`.
The session's CSRF is obtained through the existing same-origin session API, not
through a URL or a custom WebSocket header. No note bytes precede authorization.

The server sends a full Yjs V1 snapshot split into <=256 KiB raw chunks. Each
JSON `snapshot` has `epoch`, `head`, zero-based `part`, `parts`, base64 `data`.
Concatenate all chunks of that head and apply the binary update to the existing
replica. **Merge, never replace raw text or discard the local outbox.** A `ready`
message follows with epoch, head, canonical revision and Boolean `writable`.
Full snapshots rather than vector diffs are deliberate C1 simplicity; chunking
is bounded and a complete batch has a four-second send deadline.

An update frame is `{"type":"update","epoch":"UUID","operation":"UUID","data":"base64"}`.
Exact fields only. Operation UUIDs must persist with the client outbox through
reconnect. The server sends `ack` with operation, epoch, committed `seq` and
canonical `revision`; ack does not mean search indexing has finished. Incoming
`{"type":"ping"}` receives `pong`. Presence, cursors and arbitrary awareness
JSON are unsupported and rejected in C1. There are no participant lists.

Every one-second idle iteration checks live session/user, workspace membership,
ancestor/grant access and the durable DB head. Every inbound frame repeats policy
checks; updates additionally require live write access. Every outgoing chunk/ack
holds the shared policy gate through a <=2-second send. Revoked idle sockets are
actively closed; a committed revocation prevents subsequent writes and exposure.
Bytes already sent cannot be recalled. Downgraded viewers cannot write; the
`writable` hint is not an authorization capability. Client UI must handle a stale
hint by responding to rejection, and recheck capabilities when permissions change.

Permission lookup/traversal precedes the final `clock_timestamp()` session check.
The SQL round trip yields a conservative monotonic deadline measured from before
the query; a delayed result cannot extend a grant. Outgoing JSON is serialized
before authorization, then the event loop rechecks that deadline immediately
before the ASGI send and cancels backpressure at the earlier of expiry or two
seconds. The shared policy lock remains held through send/cleanup. Writes perform
their final authorization after all mutation/stamp queries, directly before the
synchronous transaction commit, with no intervening SQL or await. Authorization
linearizes at that final check; commit acknowledgement can arrive later, and
bytes already handed to the transport cannot be recalled.

Stable error codes include `invalid_message`, `invalid_update`,
`unsupported_schema`, `invalid_source`, `resync_required`, `epoch_changed`,
`operation_conflict`, `capacity`, `rate_limited`, `decoder_limit`,
`storage_unavailable`, `unauthorized`, `not_enabled`, `revision_conflict` and
`protocol_mismatch`. Authorized errors are sent through the same final gate and
the socket closes (1008); unexpected storage failures close 1011 without private
details. Unauthorized callers get no note existence or policy details. Keep
rejected pending edits recoverable; reconnect from clean server state and submit
a self-contained merged update with a new UUID when causal prerequisites are
missing. Never treat a rejected operation as synced.

## Source schema and decoder limits

Pinned Yjs 13.6.33 test replicas interoperate with pycrdt 0.14.13 (Yrs). The schema
is exactly two shared plain texts, `body` and `title`. No maps, embeds, XML,
formatting attributes, subdocuments or hidden roots. Canonical body is UTF-8
Markdown; title must already satisfy existing normalized title policy so it is
never silently rewritten relative to CRDT state. Body BOM, combining Unicode,
mixed line endings, frontmatter, wiki and unsupported syntax remain raw source.

A bounded pure-Python V1 scanner validates struct intervals, origin references
and delete-set ranges against the server frontier plus the incoming contiguous
structs. Missing insert **and delete-only** prerequisites return
`resync_required`. Native post-apply frontier and canonical serialization are
checked too; the native decoder is not trusted to report ignored pending data.
No rejected/unintegrated operation enters the log. Schema/wire validation is a
versioned restricted subset, not a general-purpose replacement for Yjs decoding.
Malformed/cyclic inputs may still fail native integration; that work is isolated.

Native decode runs in a fresh isolated Python process with no inherited DB,
cookie, S3 or provider environment. Linux `RLIMIT_AS` 384 MiB, CPU 2 seconds,
parent wall deadline 4 seconds, core dumps disabled, bounded input/output. Parent
ASGI loops never invoke native decode directly. The policy lock serializes decode
transactions across workers; S3 writes use two-second connect/read timeouts with
no retries. C1 DB connections have a three-second connection/lock timeout and
ten-second statement timeout. Writes recheck wall-clock session expiry after
decode and after materialization/checkpoint work before commit. macOS unit/interop
tests cover CPU/wall limits but cannot establish
Linux address-space enforcement. The transport refuses to enable on macOS.

Limits: 384 KiB raw update, 512 KiB frame, 16 KiB hello, 256 KiB UTF-8 body,
8 MiB checkpoint, 16 MiB retained update payloads, 100,000 operation receipts,
1,024 CRDT clients and 32,768 structs/delete ranges per decoded update. These
history limits are explicit capacity boundaries; edits remain pending when a
limit is hit. No silent history expiration or live epoch reset exists.

Across processes, DB leases cap 32 total sockets, four/user, 16/note; leases
expire in 15 seconds and renew on polling. The adapter also admits at most 32
connections before authentication. A DB-backed one-second per-user rate window
allows <=30 frames and <=1 MiB; hello consumes admission cost too. ASGI frame
queues are one message, compression is disabled and slow consumers close instead
of accumulating an unbounded outbound queue. There is no in-memory document cache.

The default Docker/Compose command is unchanged and does not enable sockets,
even with a feature environment variable. Only the explicit experimental
`python -m app.collaboration_server` composition sets the in-process bounded-server
guard and configures Uvicorn queue/frame/compression limits. It additionally
requires `COLLABORATION_ENABLED=1` and Linux. The acceptance harness selects it
only in its newly created synthetic project. This document does not authorize
using that launcher on an existing installation.

## Checkpoint, retention and recovery

The document row holds a checksummed full checkpoint and sequence pointer. At
64 suffix updates (or explicit internal `compact`), replay/round-trip validation
creates a new checkpoint transactionally. Log payloads and deduplication receipts
are retained, and DB triggers reject log UPDATE/DELETE. **C1 performs no physical
payload pruning.** The retained-byte/receipt cap eventually fails closed; C3
must establish verified backup/retention/ancient-client recovery before any pruning
migration. This is a deliberate tighter implementation than the RFC's proposed
future pruning path. Existing immutable Markdown version history is independent.

Restart reconstructs the checkpoint and contiguous suffix from PostgreSQL,
verifies checksums and materializes before accepting changes. Transport delivery
polls DB truth, so process restarts/notification loss need no sticky room state.
Clients resend unacked UUIDs after reconnect; a commit whose ack was lost returns
its original receipt. Old offline replicas merge against preserved CRDT identities
even after a checkpoint. S3/DB failures never ack a partial materialization; an
orphan S3 object can remain after DB rollback, as in existing HTTP saves.

Back up PostgreSQL epochs/checkpoints/logs/receipts/revision references/jobs and
all referenced versioned S3 objects consistently. Restore only into an isolated
environment, validate every checksum/reference, replay and compare canonical
bytes/revisions, then rebuild pgvector/Neo4j from durable jobs. No production
migration, retention deletion, proxy edits, backup execution or restore against
existing systems is authorized. Proxy/Authelia and measured capacity remain C3.

## Canonical materialization contract for future consumers

This section is an A1 audit/RFC integration contract, **not** a new event bus,
indexer, LLM call or agent implementation. The existing canonical transaction
publishes `notes(id,workspace_id,rev,title,body,deleted)`, its immutable
`versions(note_id,rev,object_key,...)` S3 reference, the CRDT operation receipt
mapping (when enabled), and `jobs(note_id,wanted)` together. The job is the current
durable **coalescing outbox**: its key is note UUID and `wanted` advances to the
latest canonical revision. It is not an append-only per-revision event stream.
An intermediate revision can be retained in history without ever being indexed.

Proposed consumer envelope `CanonicalRevisionAvailable/v1`:

| Field | Meaning and source |
| --- | --- |
| `workspace_id`, `note_id` | Stable existing UUIDs, read from canonical `notes`; never derive identity from title or a graph node. |
| `revision` | Committed `notes.rev`/`versions.rev`, not CRDT sequence, timestamp or index revision. |
| `content_sha256` | SHA-256 of exact canonical UTF-8 body bytes (including BOM/line endings), computed from the locked canonical row or verified immutable S3 revision; no whole-body hash column/event currently exists. |
| `policy_epoch` | Global `access_version.version` sampled in the same authorized read transaction. It is a live exposure fence, not durable permission or a per-note policy revision. Current jobs do not persist the epoch at write time. |
| `deleted` | Canonical tombstone state; derived consumers must remove/hide stale projections. |
| `source_epoch`, `source_sequence` | Optional CRDT provenance from the receipt/document row; separate from policy epoch and Markdown revision. HTTP notes have none. |

Suggested content idempotency key is `(workspace_id,note_id,revision,
content_sha256)`; policy changes invalidate exposure without inventing a content
revision. A1 must explicitly decide whether title/metadata changes need an
additional projection hash; body hash alone does not identify title content.
The event envelope is not emitted or persisted by C1. If A1 needs exact
write-time policy epoch or delivery of every revision, that requires its own
reviewed additive outbox design rather than assuming `jobs` supplies it.

Consume through the existing durable job/worker ownership and revision fences;
do not add a second writer competing for `jobs`, duplicate chunk/Neo4j
materializers or write derived content back through HTTP/CRDT saves. The current
worker locks the note then job, reads canonical current revision, retries failed
work durably, and marks only that revision indexed. New consumers need a separate
reviewed completion/idempotency boundary if they cannot share that lifecycle.
Graph/vector/manual/derived stores remain projections, not canonical sources.
Policy epoch changes require a fresh live session/workspace/document check before
ranking or exposure; an old event is never authorization. Existing manual/derived
separation and default-off external source consent remain unchanged.

## Verification and remaining gates

Install exact backend/browser-equivalent test dependencies with `make setup` and
`npm ci --prefix tests/collaboration-js --ignore-scripts`. `make check` discovers
the Python interop tests; missing test-only Yjs installation is an explicit skip,
not interoperability evidence. CI installs it and tests on Linux/Python 3.12 and
Node 22. Dedicated test package/lock does not alter frontend dependencies.

Run `.venv/bin/python scripts/acceptance.py --workspace-access --collaboration`
only after reserving the one local full-stack slot. It creates a unique synthetic
project/TLS CA/credentials/volumes, patches only staged temporary proxy/launcher
fixtures, tests real services and WSS, restarts only its own app, and cleans its
receipt/volumes in `finally`. Never claim injected faults as actual service outages
or mock tests as real persistence coverage. Reports contain check names/counts,
not access data, note text, raw updates or participant identities.

Before enabling beyond this experimental fixture: independent exact-head security
review, broader malformed-input/fuzz/resource load evidence, measured memory and
replay/latency budgets, complete backup/restore/retention and generic proxy tests,
explicit migration/rollback approval, then C2's lossless relative-position editor
binding, offline outbox and multi-browser UI acceptance. No C2 delivery is claimed.
