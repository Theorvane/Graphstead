# Graphstead clients and sync decisions

> Planning document grounded in `dev @ 7534aed`. No code or runtime verification was performed.

**Recommendation** — On one self-hosted server, PostgreSQL manages items, permissions, versions and change ordering. SeaweedFS stores immutable originals through its S3-compatible interface. The first release succeeds when two PCs can safely sync the same folder, users can organize phone captures on the web, and both edits remain recoverable after a network outage.

The design builds on [architecture](architecture.md), [desktop boundaries](electron-boundaries.md) and the [offline collaboration outbox](collaboration-offline-outbox.md). It extends optimistic revision checks, S3 originals, deletion history and asynchronous indexing for existing notes. The APIs, apps, figures and schedule below are proposals. The existing offline collaboration queue is disabled by default and separate from file transfer.

## 1. Release scope by client

| Client | Complete in v1 | Later extensions |
|---|---|---|
| Web | File tree, moves, uploads, downloads, trash, conflict review, existing Markdown editing and search. Add a status property to documents to switch the same list between table and Kanban views. | Custom fields, relations, formulas, large bulk operations and offline editing |
| PC desktop | Windows first. Reuse the web workspace, sync only user-selected folders in both directions, edit offline files through File Explorer, and show pending work, conflicts and storage usage. | macOS and Linux, on-demand downloads and offline editing of structured documents |
| Mobile | Start with an installable responsive web app (PWA). Search and read online, pin selected documents for offline reading on consenting devices, and queue text and small attachments for the inbox. | iOS and Android apps, share menu, background transfers where the OS permits, board editing and folder pinning |

**Shared implementation** — Keep React 19, Radix, Milkdown, esbuild and `frontend/workspace.tsx`. Build responsive screens in `presentation`. Share lossless Markdown rules in `domain`, retry and conflict handling in `application` and types in `contracts`. Use HTTP and IndexedDB in the browser, with a separate entry point and restricted adapters on PCs. Link ordinary files and managed documents by UUID. Limit v1 folder sync to ordinary files, including original `.md` files, so saving a file cannot erase board or document metadata.

**Knowledge features** — All three clients use server search. AutoRAG retrieves only authorized sources and displays their UUIDs and versions. Store user-confirmed concepts, relationships and personal memories independently of the model. Keep embeddings, summaries and suggested relationships separate as regenerable derivatives. External classification defaults off. Model outages must never block saves or sync.

## 2. Server contract

### Change feed and versions

1. Item UUIDs survive moves. Increment the item’s `rev` on every change to content, name, parent, deletion or restoration state. Use `sha256` to verify original bytes. Preserve BOMs, line endings and Unicode composition. A move is a separate change even when the hash stays the same.
2. Lock and increment a per-workspace counter row to assign a monotonic `change_seq`. Record the item version, change row, request outcome and required indexing jobs in the same PostgreSQL transaction. Preallocating ordinary sequence numbers risks missing a lower number that commits late. Never hold this lock during file transfer.
3. On first connection, return a consistent snapshot listing and its high-water mark H. Then fetch changes after H with `GET /api/changes?since=<cursor>&limit=200`. An opaque cursor binds the account, workspace, selected scope, permission generation and last position examined. Return `items, next_cursor, has_more`. Each event includes `change_seq, id, rev, op` and, when needed, `parent_id, name, size, sha256`. Never expose names, paths or hashes of inaccessible items.
4. Recheck permissions immediately before responding. Reconcile the affected scope again when permissions or selections change or a tree crosses the scope boundary. Return `410` for an expired cursor to require full reconciliation. Absence from a listing alone never implies deletion. Isolate unsent edits and process only authorized items after reauthentication.
5. Writes carry `base_rev` and a unique `operation_id`. For the same principal, operation ID and request, recheck authorization and return the previous result. Reject reuse of the ID with different content. On conflict, retain the latest version and return `409 revision_conflict`. Create exactly one conflict copy with a separate UUID within the same protection boundary where writing is allowed. Never bypass a permission change by creating a copy.

### Deletion and large transfers

- **Deletion** — Move only a matching revision to trash and propagate a minimal tombstone. Proposed retention defaults are 30 days for trash and 90 days for change history and tombstones. Record restoration as a new revision and keep both files on name collisions. If deletion races with editing, offer recovery of the edit without automatically reviving the original. Pause bulk deletion until the user confirms the count and size. Disconnecting sync or detaching a disk never implies deletion.
- **Transfer** — Check capacity and authorization at initiation and issue an upload ID. Start PCs with 8 MiB parts and two concurrent transfers. Check every part’s number, length and hash. Query status for completed part numbers and resend only missing parts. Start a new session if the source changes. Bound request sizes on the large-file path to account for existing response buffering limits and recheck permissions on every part.
- **Commit** — After assembling the S3 object, stream it to verify total length and SHA-256. Recheck permissions and base revision, then link the immutable object in the database. Keep it out of listings until the database commits. If the completion response is lost, query with the same operation ID. Clean up abandoned sessions after, for example, 48 hours. Reclaim unreferenced objects only after checking for active operations, version references and trash references.

### Recovery and security by device

**PC** — Show estimated storage per folder and let users select folders explicitly. Treat file watcher events as signals to rescan. Reconcile actual listings at startup and periodically. Flag links that escape the root, case or normalization collisions and reserved names for review without automatic overwrites. Store UUID-to-path mappings, base revisions and hashes, the cursor and transfer journal in SQLite. The cache is rebuildable. Preserve unsent originals and journal entries until acknowledgment.

Record the incoming page and operations to apply in one local transaction before advancing the cursor. Verify the temporary file’s hash and check for local changes immediately before safe replacement. On restart, reconcile unfinished work with actual files and resume. For outgoing changes, freeze the bytes at the time of the change and retry with the same ID. Show `Synced` only after all changes have been applied and acknowledged by the server. Show `Indexing for search` separately.

Adopt Electron only after separate design, security and packaging approval. Only the main process handles files, SQLite, the OS credential store and authenticated communication. Isolate the sandboxed renderer, disable Node and allow only explicit preload operations. Validate caller, origin, schema, size and permissions. Expose no arbitrary paths, SQL, URLs or IPC channels.

**Mobile** — After consent to device storage, separate pinned content and pending transfers by account. Refuse new saves when space runs low. Never evict unsent data automatically. Retry on reopening the app and warn that clearing browser data can cause loss. Exclude automatic collection. Show the unsent count before logout. On detecting revocation, stop transfers and viewing and discard managed cache entries according to policy. Immediate remote recall cannot be guaranteed for offline devices or files already exported to PCs.

### When to reconsider CouchDB

Draw on CouchDB’s change tracking and replication conflict handling. Graphstead provides conflict copies as a user-facing feature. The current architecture lets one database commit change records alongside existing permission checks, revisions and indexing jobs. Adding CouchDB would require coordinating write order, revocation, recovery and consistent backups across two databases while still needing S3 transfers. Maintaining our own feed requires testing for missed events and retries and paying the cost of serializing writes per workspace.

**Reconsider only after approval** of a requirement for multiple independent servers to commit writes for extended periods without a central server and replicate with one another later. Compare CouchDB and the current architecture under identical failure, permission and recovery scenarios then. Offline PC edits that reconnect to one server do not justify deploying CouchDB.

## 3. User journeys

1. **Offline editing** — PC B saves revision 8 while PC A edits revision 7. A preserves its local edit on reconnect. Under `1 conflict`, compare the server version and copy, then keep both or merge manually. Both binary versions are downloadable. Save the merge conditionally against revision 8 and prompt again if it has changed.
2. **Capture on the go** — Saving a note and photo on a phone shows `Queued on this device`. Once the server accepts the submission exactly once after reconnection, the status becomes `Saved to inbox`. Assign a project and status on the web or PC to show the same document on the Kanban board. After indexing, search results lead back to the source.
3. **Large upload** — A PC shuts down 60% through a 2 GiB upload. After restart, `Resume transfer` shows server-confirmed parts and remaining bytes. Send only missing parts and show the file on the other PC after verification and commit. Explain why retransmission is needed if the session expires or the source changes.

## 4. MVP issue order and acceptance criteria

The numbers are planning references. Open a separate issue for each row with exclusions, owner, impact and consent conditions. Keep features off by default and allow work to stop at each stage.

| Phase and issue | Prerequisites | Scope and acceptance criteria |
|---|---|---|
| M0 · 01 Contract and storage budget | None | Agree on file and document boundaries, permissions, retention and offline consent. Estimate space for originals, temporary copies, trash and backups on target hardware. |
| M1 · 02 Change ledger | 01 | Add recording alone to existing note writes. Zero missed or spurious events across concurrent commits, rollbacks and deletions. |
| M1 · 03 Read feed | 02 | Handle snapshots, pagination and expiration. Zero private items exposed when access is revoked during pagination. |
| M1 · 04 File tree and trash | 03 | Start with small files on the web. Move, delete and restore them. Preserve originals on same-name restores and stale deletion requests. |
| M1 · 05 Resumable uploads | 04 | Reproduce missing parts, lost completion responses and insufficient space on real S3-compatible storage. One committed copy with a matching hash. |
| M2 · 06 Shared conflict handling | 04 | Reproduce simultaneous edits and deletion races in two browsers. One copy even after retries, zero copies on permission errors. |
| M2 · 07 Read-only PC pilot | 05 and 06, desktop security approval | Download selected folders only. Block unauthorized IPC, recover from forced termination and protect local edits. |
| M2 · 08 Two-way PC pilot | 07 | Test editing and transfer failures on two PCs. Zero server deletions on disk removal. On anomalies, stop outbound transfers only. |
| M3 · 09 Mobile inbox and pinning | 05 and 06, storage and capture consent approval | Verify offline reading, restart, duplicate submissions and logout at 390px and on a real phone. |
| M3 · 10 Table and Kanban | 04 and 09 | Reflect status changes in both views of the same UUID while preserving the inbox original. |
| M3 · 11 Search and memory links | 10 | Allow saves during indexing delays and model outages. Preserve manual relationships after model replacement. Hide results and citations after revocation. |

**Operations** — On a small self-hosted server, start with pages of 200 changes and poll less often when idle. Limit transfer and indexing concurrency separately. Tune defaults using 10,000 synthetic files and a single 2 GiB file. Measure peak memory, free disk space, propagation delay and indexing backlog. Stop new uploads when space runs low and preserve originals for recovery. Restore a PostgreSQL backup together with S3 objects from the same point in time and compare hashes. Sync cannot replace backups.

**Release gates** — Verify server features with real local services and check the UI on desktop and at 390px. Obtain test evidence and independent review for the latest commit of each PR. PC installer packages and update signing, mobile distribution and transfers to external models require separate approval. This document is for planning only.
