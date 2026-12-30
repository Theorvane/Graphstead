import assert from "node:assert/strict";
import test from "node:test";
import { build } from "../frontend/node_modules/esbuild/lib/main.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// Bundle test modules together so all replicas use one exact Yjs constructor.
const directory = await mkdtemp(join(tmpdir(), "graphstead-c2-unit-"));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({
  stdin: {
    contents: `export * from './frontend/adapters/web/collaboration-source.ts';
      export * from './frontend/adapters/web/collaboration-session.ts';
      export * from './frontend/adapters/web/collaboration-block-transactions.ts';
      export * from './frontend/adapters/web/collaboration-codec.ts';
      export * from './frontend/adapters/web/collaboration-socket.ts';
      export * from './frontend/contracts/awareness.ts';
      export * from './frontend/adapters/web/awareness-socket.ts';
      export * from './frontend/application/collaboration-lifecycle.ts';
      export * from './frontend/application/collaboration-feature-guard.ts';
      export * from './frontend/application/collaboration-sync-state.ts';
      export * from './frontend/application/collaboration-outbox-service.ts';
      export * from './frontend/adapters/web/collaboration-outbox.ts';
      export * from './frontend/adapters/web/collaboration-tabs.ts';
      export {CollaborationLifecycle as LateRegisteredLifecycle} from './frontend/application/collaboration-lifecycle.ts?late-registration';
      export {SourceReplica as LocalAdmissionReplica} from './frontend/adapters/web/collaboration-source.ts?local-admission';
      export {reduceSyncState as DropRejectedOnReconnectReducer} from './frontend/application/collaboration-sync-state.ts?drop-rejected';
      export {OfflineOutboxCoordinator as UnleasedOutboxCoordinator} from './frontend/application/collaboration-outbox-service.ts?skip-lease';
      export {OfflineOutboxCoordinator as SerializedEpochOutboxCoordinator} from './frontend/application/collaboration-outbox-service.ts?serialized-epoch';
      export {OfflineOutboxCoordinator as UncaughtTransportOutboxCoordinator} from './frontend/application/collaboration-outbox-service.ts?uncaught-transport';
      export {OfflineOutboxCoordinator as PrematureDismissOutboxCoordinator} from './frontend/application/collaboration-outbox-service.ts?premature-dismiss';
      export {OfflineOutboxCoordinator as UncheckedPostSaveLeaseCoordinator} from './frontend/application/collaboration-outbox-service.ts?skip-post-save-lease';
      export {OfflineOutboxCoordinator as DiscardRestoreOnEpochCoordinator} from './frontend/application/collaboration-outbox-service.ts?discard-restore-on-epoch';
      export {OfflineOutboxCoordinator as StaleCanonicalCommitCoordinator} from './frontend/application/collaboration-outbox-service.ts?stale-canonical-commit';
      export {createCollaborationFeatureGuard as RelaxedViewerGuard} from './frontend/application/collaboration-feature-guard.ts?relax-viewer';
      export * as Y from 'yjs';`,
    resolveDir: root,
  },
  nodePaths: [join(root, "frontend/node_modules")],
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{name:'lifecycle-late-registration-control',setup(builder){
    builder.onResolve({filter:/\?late-registration$/},args=>({path:resolve(root,args.path.replace(/\?late-registration$/,'')),namespace:'late-registration'}));
    builder.onLoad({filter:/.*/,namespace:'late-registration'},args=>{
      let source=readFileSync(args.path,'utf8');
      // Test-only mutation: deliberately move ownership back after start().
      assert.ok(source.includes('    this.pending = pending;'));
      source=source.replace('    this.pending = pending;','    // late-registration mutation');
      source=source.replace('      activation = start();','      activation = start();\n      this.pending = pending;');
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?local-admission$/},args=>({path:resolve(root,args.path.replace(/\?local-admission$/,'')),namespace:'local-admission'}));
    builder.onLoad({filter:/.*/,namespace:'local-admission'},args=>{
      let source=readFileSync(args.path,'utf8');
      assert.ok(source.includes('const admissionOrigin = this.remoteOrigin;'));
      source=source.replace('const admissionOrigin = this.remoteOrigin;','const admissionOrigin = this.localOrigin;');
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?drop-rejected$/},args=>({path:resolve(root,args.path.replace(/\?drop-rejected$/,'')),namespace:'drop-rejected'}));
    builder.onLoad({filter:/.*/,namespace:'drop-rejected'},args=>{
      let source=readFileSync(args.path,'utf8');
      assert.ok(source.includes('case "reconnected": {'));
      source=source.replace(
        'case "reconnected": {\n      if (current.halted) {\n        return { ...current, online: true };\n      }',
        'case "reconnected": {\n      return { ...current, state: "durable_committed", online: true, rejectedOperations: [] };',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?skip-lease$/},args=>({path:resolve(root,args.path.replace(/\?skip-lease$/,'')),namespace:'skip-lease'}));
    builder.onLoad({filter:/.*/,namespace:'skip-lease'},args=>{
      let source=readFileSync(args.path,'utf8');
      assert.ok(source.includes('if (this.tabs && this.guard.canUseMultiTabLease().allowed) {'));
      source=source.replace(
        'if (this.tabs && this.guard.canUseMultiTabLease().allowed) {',
        'if (false && this.tabs && this.guard.canUseMultiTabLease().allowed) {',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?serialized-epoch$/},args=>({path:resolve(root,args.path.replace(/\?serialized-epoch$/,'')),namespace:'serialized-epoch'}));
    builder.onLoad({filter:/.*/,namespace:'serialized-epoch'},args=>{
      let source=readFileSync(args.path,'utf8');
      const target = '  async handleEpochChanged(\n    reason: string,\n    canonicalRevision?: number,\n    broadcast = true,\n  ): Promise<SyncStateSnapshot> {\n    this.markEpochChangedSynchronously(reason, canonicalRevision, broadcast);';
      assert.ok(source.includes(target));
      source=source.replace(
        target,
        '  async handleEpochChanged(\n    reason: string,\n    canonicalRevision?: number,\n    broadcast = true,\n  ): Promise<SyncStateSnapshot> {\n    return this.serialize(async () => {\n    this.markEpochChangedSynchronously(reason, canonicalRevision, broadcast);',
      );
      const endTarget = '        if (this.isPermissionLost()) return;\n        await this.storage.save(this.buildRecord());\n      }).catch(() => undefined);\n    }\n    return this.stateSnapshot;\n  }';
      assert.ok(source.includes(endTarget));
      source=source.replace(
        endTarget,
        '        if (this.isPermissionLost()) return;\n        await this.storage.save(this.buildRecord());\n      }).catch(() => undefined);\n    }\n    return this.stateSnapshot;\n    });\n  }',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?uncaught-transport$/},args=>({path:resolve(root,args.path.replace(/\?uncaught-transport$/,'')),namespace:'uncaught-transport'}));
    builder.onLoad({filter:/.*/,namespace:'uncaught-transport'},args=>{
      let source=readFileSync(args.path,'utf8');
      const target = '          let outcome: OutboxTransportOutcome;\n          try {\n            outcome = await this.transport.sendOperation(inFlightEntry.operation, leaseToken);\n          } catch (error) {';
      assert.ok(source.includes(target));
      source=source.replace(
        target,
        '          let outcome: OutboxTransportOutcome;\n          try {\n            outcome = await this.transport.sendOperation(inFlightEntry.operation, leaseToken);\n          } catch (error) {\n            throw error;',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?premature-dismiss$/},args=>({path:resolve(root,args.path.replace(/\?premature-dismiss$/,'')),namespace:'premature-dismiss'}));
    builder.onLoad({filter:/.*/,namespace:'premature-dismiss'},args=>{
      let source=readFileSync(args.path,'utf8');
      const target = '        const nextEntries = this.entries.filter(\n          (entry) => !(entry.status === "rejected" && entry.operation.operationId === operationId),\n        );\n        if (this.guard.flags.offlineOutboxEnabled && this.consented()) {\n          await this.storage.save(this.buildRecord({ entries: nextEntries }));\n        }';
      assert.ok(source.includes(target));
      source=source.replace(
        target,
        '        const nextEntries = this.entries.filter(\n          (entry) => !(entry.status === "rejected" && entry.operation.operationId === operationId),\n        );\n        this.entries = nextEntries;\n        if (this.guard.flags.offlineOutboxEnabled && this.consented()) {\n          await this.storage.save(this.buildRecord({ entries: nextEntries }));\n        }',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?discard-restore-on-epoch$/},args=>({path:resolve(root,args.path.replace(/\?discard-restore-on-epoch$/,'')),namespace:'discard-restore-on-epoch'}));
    builder.onLoad({filter:/.*/,namespace:'discard-restore-on-epoch'},args=>{
      let source=readFileSync(args.path,'utf8');
      const loadGuard = '        if (this.isPermissionLost()) return this.stateSnapshot;\n\n        if (!record) {';
      assert.ok(source.includes(loadGuard));
      source=source.replace(loadGuard, '        if (this.isTerminallyHalted()) return this.stateSnapshot;\n\n        if (!record) {');
      const epochPersist = '      await this.runOnStorageChain(async () => {\n        if (this.isPermissionLost()) return;\n        if (!this.hydrated) {';
      assert.ok(source.includes(epochPersist));
      source=source.replace(
        epochPersist,
        '      await this.storage.save(this.buildRecord()).catch(() => undefined);\n      if (false) await this.runOnStorageChain(async () => {\n        if (this.isPermissionLost()) return;\n        if (!this.hydrated) {',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?stale-canonical-commit$/},args=>({path:resolve(root,args.path.replace(/\?stale-canonical-commit$/,'')),namespace:'stale-canonical-commit'}));
    builder.onLoad({filter:/.*/,namespace:'stale-canonical-commit'},args=>{
      let source=readFileSync(args.path,'utf8');
      const postSave = '        // Recheck terminal epoch/permission fences and monotonic cursors after async save\n        // so an epoch change arriving mid-save cannot be regressed by this stale candidate.\n        if (\n          this.isTerminallyHalted() ||\n          canonicalRevision < this.committedRevision ||\n          canonicalRevision < this.stateSnapshot.canonicalRevision ||\n          serverSeq < this.committedServerSeq ||\n          serverSeq < this.stateSnapshot.durableHeadSeq\n        ) {\n          return false;\n        }\n        this.canonicalSnapshot = canonicalSnapshot;\n        this.committedServerSeq = Math.max(\n          this.committedServerSeq,\n          serverSeq,\n          this.stateSnapshot.durableHeadSeq,\n        );\n        this.committedRevision = Math.max(\n          this.committedRevision,\n          canonicalRevision,\n          this.stateSnapshot.canonicalRevision,\n        );';
      assert.ok(source.includes(postSave));
      source=source.replace(
        postSave,
        '        if (this.isPermissionLost()) return false;\n        this.canonicalSnapshot = canonicalSnapshot;\n        this.committedServerSeq = serverSeq;\n        this.committedRevision = canonicalRevision;',
      );
      const clampRev = '    const committedRevision = Math.max(\n      overrides.committedRevision ?? this.committedRevision,\n      this.committedRevision,\n      this.stateSnapshot.canonicalRevision,\n    );';
      assert.ok(source.includes(clampRev));
      source=source.replace(clampRev, '    const committedRevision = overrides.committedRevision ?? this.committedRevision;');
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?skip-post-save-lease$/},args=>({path:resolve(root,args.path.replace(/\?skip-post-save-lease$/,'')),namespace:'skip-post-save-lease'}));
    builder.onLoad({filter:/.*/,namespace:'skip-post-save-lease'},args=>{
      let source=readFileSync(args.path,'utf8');
      const target = '          // Recheck epoch/permission fence AND lease ownership immediately after the in-flight save\n          // and before invoking transport so an expired lease or retired epoch can never transmit.\n          if (this.stateSnapshot.halted || this.isTerminallyHalted()) {\n            return {\n              flushedCount,\n              skippedReason: "halted",\n              leaseFencingToken,\n              state: this.stateSnapshot,\n            };\n          }\n          if (!leaseStillActive()) {';
      assert.ok(source.includes(target));
      source=source.replace(
        target,
        '          if (this.stateSnapshot.halted || this.isTerminallyHalted()) {\n            return {\n              flushedCount,\n              skippedReason: "halted",\n              leaseFencingToken,\n              state: this.stateSnapshot,\n            };\n          }\n          if (false && !leaseStillActive()) {',
      );
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
    builder.onResolve({filter:/\?relax-viewer$/},args=>({path:resolve(root,args.path.replace(/\?relax-viewer$/,'')),namespace:'relax-viewer'}));
    builder.onLoad({filter:/.*/,namespace:'relax-viewer'},args=>{
      let source=readFileSync(args.path,'utf8');
      assert.ok(source.includes('if (context.role === "viewer") {'));
      source=source.replace('if (context.role === "viewer") {', 'if (false && context.role === "viewer") {');
      return {contents:source,loader:'ts',resolveDir:dirname(args.path)};
    });
  }}],
});
const output = join(directory, "client.mjs");
await writeFile(output, result.outputFiles[0].text);
const { SourceReplica, SourceSlice, sourceDelta, scalarText, Y, CollaborationSession, encodeBytes, decodeBytes, connectCollaboration, CollaborationLifecycle, LateRegisteredLifecycle, buildAwarenessSocketUrl, connectAwareness, validateAwarenessDisplayName, validateAwarenessInboundFrame, validateAwarenessSelection } = await import(pathToFileURL(output));
test.after(async () => rm(directory, { recursive: true, force: true }));
const epoch = "00000000-0000-4000-8000-000000000001";
let sequence = 10;
const operationId = () => `00000000-0000-4000-8000-${String(sequence++).padStart(12, "0")}`;
const seed = (raw = "Alpha\r\n\r\nBeta") => {
  const doc = new Y.Doc({ gc: false });
  doc.getText("body").insert(0, raw);
  doc.getText("title").insert(0, "Synthetic");
  return Y.encodeStateAsUpdate(doc);
};
function client(persistence) {
  const frames = [], states = [];
  const session = new CollaborationSession({ epoch, operationId, send: (frame) => frames.push(JSON.parse(frame)), changed: (status) => states.push(status), persistence });
  return { session, frames, states };
}
function ready(session, bytes = seed(), head = 0, writable = true) {
  session.connected("synthetic-csrf");
  session.receive(JSON.stringify({ type: "snapshot", epoch, head, part: 0, parts: 1, data: encodeBytes(bytes) }));
  session.receive(JSON.stringify({ type: "ready", epoch, head, revision: head + 1, writable }));
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const { AnchoredSourceTransaction } = await import(pathToFileURL(output));
const { LocalAdmissionReplica } = await import(pathToFileURL(output));
const {
  DEFAULT_COLLABORATION_FLAGS,
  createCollaborationFeatureGuard,
  createInitialSyncState,
  reduceSyncState,
  OfflineOutboxCoordinator,
  IndexedDbOutboxStorage,
  InMemoryOutboxStore,
  InMemoryOutboxStorage,
  validateOutboxRecord,
  BrowserMultiTabCoordinator,
  createInMemoryTabHub,
  DropRejectedOnReconnectReducer,
  UnleasedOutboxCoordinator,
  SerializedEpochOutboxCoordinator,
  UncaughtTransportOutboxCoordinator,
  PrematureDismissOutboxCoordinator,
  UncheckedPostSaveLeaseCoordinator,
  DiscardRestoreOnEpochCoordinator,
  StaleCanonicalCommitCoordinator,
  RelaxedViewerGuard,
} = await import(pathToFileURL(output));

test("source deltas preserve BOM, astral scalars, normalization, mixed seams and unsupported syntax", () => {
  const prefix = "\ufeff---\r\nkey: Cafe\u0301\r\n---\r\n\r\n";
  const tail = "\r\n\r\n[[id:synthetic|별]]\n<Component />\rfinal";
  const initial = prefix + "👩‍💻 Hello" + tail;
  const next = prefix + "👨‍💻 Hello!" + tail;
  const replica = new SourceReplica(); replica.merge(seed(initial));
  replica.edit(sourceDelta(initial, next));
  assert.equal(replica.body.toString(), next);
  assert.throws(() => replica.edit({ from: prefix.length + 1, to: prefix.length + 1, insert: "x" }));
  assert.throws(() => replica.edit({ from: 0, to: 0, insert: "\ud800" }));
  assert.equal(scalarText("👩Cafe\u0301"), true);
  replica.undo.undo(); assert.equal(replica.body.toString(), initial);
  replica.undo.redo(); assert.equal(replica.body.toString(), next);
});

test("same/different-slice concurrent updates commute, duplicate/reordered updates converge", () => {
  const initial = seed();
  const a = new SourceReplica(), b = new SourceReplica(); a.merge(initial); b.merge(initial);
  const updatesA = [], updatesB = [];
  a.doc.on("update", (update, origin) => { if (origin !== a.remoteOrigin) updatesA.push(update); });
  b.doc.on("update", (update, origin) => { if (origin !== b.remoteOrigin) updatesB.push(update); });
  a.edit({ from: 2, to: 2, insert: "A" }); a.edit({ from: 3, to: 3, insert: "👩" });
  b.edit({ from: 2, to: 2, insert: "B" }); b.edit({ from: b.body.length, to: b.body.length, insert: "\r\n[[Wiki]]" });
  for (const update of [...updatesB].reverse()) { a.merge(update); a.merge(update); }
  for (const update of [...updatesA].reverse()) b.merge(update);
  assert.equal(a.body.toString(), b.body.toString());
  a.undo.undo();
  assert.ok(a.body.toString().includes("B"));
  assert.ok(a.body.toString().includes("[[Wiki]]"));
});

test("relative slices and selection follow remote prefixes; stale composition never overwrites remote edits", () => {
  const a = new SourceReplica(), b = new SourceReplica(); const initial = seed(); a.merge(initial); b.merge(initial);
  const slice = new SourceSlice(a, 0, 5), caret = a.anchor(2);
  b.edit({ from: 0, to: 0, insert: "New " }); a.merge(Y.encodeStateAsUpdate(b.doc));
  assert.equal(a.resolve(caret), 6);
  assert.equal(slice.apply("Alpha", { from: 1, to: 2, insert: "X" }), false);
  assert.equal(a.body.toString(), "New Alpha\r\n\r\nBeta");
  assert.equal(slice.apply(slice.range().text, { from: 4, to: 5, insert: "a" }), true);
});

test("synced requires snapshot-ready and durable ack, duplicate old receipts never regress cursor", async () => {
  const { session, frames } = client();
  assert.equal(session.status.phase, "connecting"); ready(session); await tick();
  assert.equal(session.status.phase, "synced");
  session.replica.edit({ from: 0, to: 0, insert: "X" }); await tick();
  assert.equal(session.status.phase, "syncing");
  const update = frames.find((frame) => frame.type === "update"); assert.ok(update);
  const ack = { type: "ack", epoch, operation: update.operation, seq: 1, revision: 2 };
  session.receive(JSON.stringify(ack)); session.receive(JSON.stringify(ack));
  assert.equal(session.status.phase, "syncing", "receipt alone does not prove catch-up to that head");
  session.receive(JSON.stringify({ type: "snapshot", epoch, head: 1, part: 0, parts: 1, data: encodeBytes(Y.encodeStateAsUpdate(session.replica.doc)) }));
  session.receive(JSON.stringify({ type: "ready", epoch, head: 1, revision: 2, writable: true }));
  assert.equal(session.status.phase, "synced"); assert.equal(session.status.head, 1);
  assert.equal(session.status.indexing, "unknown"); assert.equal(session.status.presence, "unsupported");
});

test("disconnect/reconnect merges full state and resends the same operation UUID after lost ack", async () => {
  const initial = seed();
  const { session, frames } = client(); ready(session, initial); await tick();
  session.replica.edit({ from: 0, to: 0, insert: "Offline " }); await tick();
  const first = frames.find((frame) => frame.type === "update");
  session.disconnected(); assert.equal(session.status.phase, "offline");
  const server = new SourceReplica(); server.merge(initial); server.merge(decodeBytes(first.data, 384 * 1024));
  // Reconnect includes committed edit whose acknowledgement was lost.
  ready(session, Y.encodeStateAsUpdate(server.doc), 1); await tick();
  const updates = frames.filter((frame) => frame.type === "update");
  assert.equal(updates[1].operation, first.operation);
  assert.equal(session.replica.body.toString(), "Offline Alpha\r\n\r\nBeta");
});

test("persisted queue restores exact replica identities and UUIDs before catch-up", async () => {
  const initial = seed();
  let record = null;
  const persistence = { port: { read: async () => record, write: async (value) => { record = structuredClone(value); }, purge: async () => { record = null; } }, record: (snapshot, pending, head) => ({ snapshot, pending, head, scope: { account: epoch, workspace: epoch, note: epoch, epoch } }) };
  const original = client(persistence); ready(original.session, initial); await tick();
  original.session.disconnected();
  original.session.replica.edit({ from: 0, to: 0, insert: "Persisted " }); await tick();
  assert.equal(record.pending.length, 1);
  const restored = client(persistence); await restored.session.restore();
  assert.equal(restored.session.replica.body.toString(), original.session.replica.body.toString());
  ready(restored.session, initial); await tick();
  assert.equal(restored.session.replica.body.toString(), "Persisted Alpha\r\n\r\nBeta");
  assert.equal(restored.frames.find((frame) => frame.type === "update").operation, record.pending[0].operation);
  await restored.session.invalidate(); assert.equal(record, null);
  assert.equal(restored.session.replica.body.toString(), "");
  assert.equal(restored.session.replica.title.toString(), "");
});

test("epoch errors halt without replay or HTTP fallback; recovery export requires current authorization", async () => {
  const { session, frames } = client(); ready(session); await tick();
  session.replica.edit({ from: 0, to: 0, insert: "Draft " }); await tick();
  session.receive(JSON.stringify({ type: "error", code: "epoch_changed" }));
  assert.equal(session.status.phase, "recovery");
  assert.equal(session.status.writable, false);
  assert.equal(await session.exportRecovery(async () => true), "Draft Alpha\r\n\r\nBeta");
  await assert.rejects(session.exportRecovery(async () => false));
  const count = frames.length; session.connected("csrf"); assert.equal(frames.length, count);
  await session.invalidate(); await assert.rejects(session.exportRecovery(async () => true));
});

test("invalid, oversized, out-of-order, wrong-epoch frames and ready-before-snapshot fail closed", () => {
  for (const frame of [
    "null", "[]", "x".repeat(512 * 1024 + 1),
    JSON.stringify({ type: "ready", epoch, head: 0, revision: 1, writable: true }),
    JSON.stringify({ type: "snapshot", epoch, head: 0, part: 1, parts: 2, data: "AAA=" }),
    JSON.stringify({ type: "snapshot", epoch: operationId(), head: 0, part: 0, parts: 1, data: "AAA=" }),
    JSON.stringify({ type: "awareness", users: [] }),
  ]) {
    const { session } = client(); session.receive(frame);
    assert.equal(session.status.phase, "recovery"); assert.equal(session.status.writable, false);
  }
});

test("readonly ready never permits write transmission; unauthorized clears visible data", async () => {
  const { session, frames } = client(); ready(session, seed(), 0, false); await tick();
  assert.equal(session.status.writable, false);
  session.replica.edit({ from: 0, to: 0, insert: "Denied " }); await tick();
  assert.equal(session.status.phase, "recovery");
  assert.equal(frames.filter((frame) => frame.type === "update").length, 0);
  await session.invalidate(); assert.equal(session.replica.body.toString(), "");
});

test("storage failures halt queue transmission and preserve in-memory recovery draft", async () => {
  const persistence = { port: { read: async () => null, write: async () => { throw new Error("private mode"); }, purge: async () => {} }, record: (snapshot, pending, head) => ({ snapshot, pending, head, scope: { account: epoch, workspace: epoch, note: epoch, epoch } }) };
  const { session, frames } = client(persistence); ready(session); await tick();
  assert.equal(session.status.phase, "recovery");
  assert.equal(frames.filter((frame) => frame.type === "update").length, 0);
});

test("chunked snapshots stay incomplete until ordered parts and ready; acknowledgement order cannot regress head", async () => {
  const { session, frames } = client();
  const bytes = seed(); const middle = Math.floor(bytes.length / 2);
  session.connected('csrf');
  session.receive(JSON.stringify({type:'snapshot',epoch,head:0,part:0,parts:2,data:encodeBytes(bytes.slice(0,middle))}));
  assert.equal(session.status.phase,'syncing');assert.equal(session.replica.body.toString(),'');
  session.receive(JSON.stringify({type:'snapshot',epoch,head:0,part:1,parts:2,data:encodeBytes(bytes.slice(middle))}));
  session.receive(JSON.stringify({type:'ready',epoch,head:0,revision:1,writable:true}));await tick();
  session.replica.edit({from:0,to:0,insert:'A'});session.replica.edit({from:1,to:1,insert:'B'});await tick();
  const updates=frames.filter(frame=>frame.type==='update');assert.equal(updates.length,2);
  session.receive(JSON.stringify({type:'ack',epoch,operation:updates[1].operation,seq:2,revision:3}));
  session.receive(JSON.stringify({type:'ack',epoch,operation:updates[0].operation,seq:1,revision:2}));
  assert.equal(session.status.head,2);assert.equal(session.status.revision,3);assert.equal(session.status.pending,0);
  assert.equal(session.status.phase,'syncing');
});

test("bounded queue halts with recoverable source and never silently drops into synced", async () => {
  const {session}=client();ready(session);await tick();session.disconnected();
  for(let i=0;i<129;i++)session.replica.edit({from:0,to:0,insert:'x'});
  assert.equal(session.status.phase,'recovery');assert.equal(session.status.pending,128);
  assert.ok((await session.exportRecovery(async()=>true)).startsWith('x'.repeat(129)));
});

test("socket uses fixed same-origin WSS and first-frame CSRF; policy close clears source without reconnect", async (t) => {
  const instances=[];
  class Socket {
    static OPEN=1; readyState=1;bufferedAmount=0;frames=[];
    constructor(url,protocol){this.url=String(url);this.protocol=protocol;instances.push(this);}
    send(frame){this.frames.push(JSON.parse(frame));}
    close(){this.readyState=3;this.onclose?.({code:1000});}
  }
  t.mock.method(globalThis,'setInterval',()=>123);
  t.mock.method(globalThis,'clearInterval',()=>{});
  const previousWindow=globalThis.window,previousSocket=globalThis.WebSocket;
  globalThis.window={location:{origin:'https://source.example.invalid'}};globalThis.WebSocket=Socket;
  try {
    const statuses=[];
    const connection=connectCollaboration({workspace:epoch,note:epoch,epoch,csrf:async()=>'synthetic-csrf',changed:status=>statuses.push(status)});
    await tick();const socket=instances[0];assert.equal(socket.url,`wss://source.example.invalid/api/collaboration/${epoch}/${epoch}/ws`);
    assert.equal(socket.protocol,'graphstead-source-v1');socket.onopen();
    assert.deepEqual(socket.frames[0],{type:'hello',protocol:1,epoch,csrf:'synthetic-csrf'});
    socket.onmessage({data:JSON.stringify({type:'snapshot',epoch,head:0,part:0,parts:1,data:encodeBytes(seed())})});
    socket.onmessage({data:JSON.stringify({type:'ready',epoch,head:0,revision:1,writable:true})});
    assert.ok(connection.session.replica.body.length>0);
    socket.onclose({code:1008});await tick();
    assert.equal(connection.session.status.phase,'permission-lost');assert.equal(connection.session.replica.body.length,0);
    const redacted=new Y.Doc();Y.applyUpdate(redacted,Y.encodeStateAsUpdate(connection.session.replica.doc));
    assert.equal(redacted.getText('body').toString(),'');assert.equal(redacted.getText('title').toString(),'');
    assert.equal(instances.length,1);connection.close();
    assert.ok(statuses.some(status=>status.phase==='synced'));
  } finally {globalThis.window=previousWindow;globalThis.WebSocket=previousSocket;}
});

test("session API denial invalidates; late CSRF result cannot open a socket after lifecycle close", async () => {
  const previousWindow=globalThis.window,previousSocket=globalThis.WebSocket;
  let opened=0;globalThis.window={location:{origin:'https://source.example.invalid'}};
  globalThis.WebSocket=class {constructor(){opened++;}};
  try {
    const denied=connectCollaboration({workspace:epoch,note:epoch,epoch,csrf:async()=>{throw Object.assign(new Error('denied'),{status:401});},changed:()=>{}});
    await tick();assert.equal(denied.session.status.phase,'permission-lost');assert.equal(opened,0);
    let finish;const late=connectCollaboration({workspace:epoch,note:epoch,epoch,csrf:()=>new Promise(resolve=>{finish=resolve;}),changed:()=>{}});
    await late.invalidate();finish('csrf');await tick();assert.equal(opened,0);
  } finally {globalThis.window=previousWindow;globalThis.WebSocket=previousSocket;}
});

test("revocation during a failed queued persistence write remains terminal and releases prior CRDT structs", async () => {
  let rejectWrite;
  const persistence={port:{read:async()=>null,write:()=>new Promise((_,reject)=>{rejectWrite=reject;}),purge:async()=>{}},record:(snapshot,pending,head)=>({snapshot,pending,head,scope:{account:epoch,workspace:epoch,note:epoch,epoch}})};
  const {session}=client(persistence);ready(session);await tick();
  const invalidation=session.invalidate();rejectWrite(new Error('quota'));await invalidation;await tick();
  assert.equal(session.status.phase,'permission-lost');assert.equal(session.replica.body.length,0);
  assert.equal(Y.encodeStateAsUpdate(session.replica.doc).length,2);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function lifecycleHandle(name, purge = Promise.resolve()) {
  return {
    name, source: "synthetic source", closed: 0, invalidated: 0,
    close() { this.closed++; },
    invalidate() { this.invalidated++; this.source = ""; return purge; },
  };
}
const immediateActivation = (handle) => ({ ready: Promise.resolve(handle), cancel() {} });

test("lifecycle handoff hides and invalidates synchronously and waits for purge before replacement", async () => {
  const views = [], purge = deferred();
  const lifecycle = new CollaborationLifecycle(handle => views.push(handle?.name ?? null));
  const first = lifecycleHandle("first", purge.promise), next = lifecycleHandle("next");
  assert.equal(await lifecycle.replace(() => immediateActivation(first)), "presented");
  let started = false;
  const replacing = lifecycle.replace(() => { started = true; return immediateActivation(next); });
  assert.equal(lifecycle.current, null); assert.equal(first.source, "");
  assert.equal(first.closed, 1); assert.equal(first.invalidated, 1); assert.equal(started, false);
  await tick(); assert.equal(started, false);
  purge.resolve(); assert.equal(await replacing, "presented");
  assert.deepEqual(views, ["first", null, "next"]);
  await lifecycle.stop(); assert.equal(next.source, "");
});

test("superseded pending activation is cancelled and its late handle purged before the next factory starts", async () => {
  const views = [], ready = deferred(), purge = deferred(); let cancelled = 0, nextStarted = false;
  const lifecycle = new CollaborationLifecycle(handle => views.push(handle?.name ?? null));
  const first = lifecycle.replace(() => ({ ready: ready.promise, cancel() { cancelled++; } }));
  await tick();
  const late = lifecycleHandle("late", purge.promise), next = lifecycleHandle("next");
  const second = lifecycle.replace(() => { nextStarted = true; return immediateActivation(next); });
  assert.equal(cancelled, 1); ready.resolve(late); await tick();
  assert.equal(late.source, ""); assert.equal(late.closed, 1); assert.equal(nextStarted, false);
  purge.resolve(); assert.equal(await first, "superseded"); assert.equal(await second, "presented");
  assert.deepEqual(views, [null, "next"]); await lifecycle.stop();
});

test("terminal stop waits for late activation cleanup and permanently rejects new activation", async () => {
  const ready = deferred(), purge = deferred(), views = []; let cancelled = false, stopped = false;
  const lifecycle = new CollaborationLifecycle(handle => views.push(handle?.name ?? null));
  const activating = lifecycle.replace(() => ({ ready: ready.promise, cancel() { cancelled = true; } }));
  await tick();
  const stopping = lifecycle.stop().then(() => { stopped = true; });
  assert.equal(cancelled, true); assert.equal(lifecycle.current, null);
  let invoked = false;
  assert.equal(await lifecycle.replace(() => { invoked = true; throw new Error("must not start"); }), "stopped");
  assert.equal(invoked, false); await tick(); assert.equal(stopped, false);
  const late = lifecycleHandle("private late source", purge.promise); ready.resolve(late); await tick();
  assert.equal(late.source, ""); assert.equal(stopped, false);
  purge.resolve(); await stopping; assert.equal(await activating, "stopped");
  assert.deepEqual(views, [null]); assert.equal(stopped, true);
});

test("rapid replacements cannot start a superseded factory behind a cleanup barrier", async () => {
  const purge = deferred(), lifecycle = new CollaborationLifecycle(() => {});
  await lifecycle.replace(() => immediateActivation(lifecycleHandle("first", purge.promise)));
  let middleStarted = false;
  const middle = lifecycle.replace(() => { middleStarted = true; return immediateActivation(lifecycleHandle("middle")); });
  const last = lifecycleHandle("last"), final = lifecycle.replace(() => immediateActivation(last));
  purge.resolve(); assert.equal(await middle, "superseded"); assert.equal(middleStarted, false);
  assert.equal(await final, "presented"); assert.equal(lifecycle.current, last); await lifecycle.stop();
});

test("cancelled activation rejection is expected cancellation, not a reason to reopen or break replacement", async () => {
  const ready = deferred(), lifecycle = new CollaborationLifecycle(() => {});
  const first = lifecycle.replace(() => ({ ready: ready.promise, cancel() { ready.reject(new Error("cancelled")); } }));
  await tick(); const next = lifecycleHandle("next");
  const second = lifecycle.replace(() => immediateActivation(next));
  assert.equal(await first, "superseded"); assert.equal(await second, "presented"); await lifecycle.stop();
});

test("cleanup failures leave state hidden and prevent later factories or retired-handle reuse", async () => {
  const purge = deferred(), lifecycle = new CollaborationLifecycle(() => {});
  const first = lifecycleHandle("first", purge.promise);
  await lifecycle.replace(() => immediateActivation(first));
  let invoked = false;
  const replacing = lifecycle.replace(() => { invoked = true; return immediateActivation(lifecycleHandle("next")); });
  const denied = assert.rejects(replacing, /cleanup failed/);
  purge.reject(new Error("injected storage failure")); await denied;
  assert.equal(first.source, ""); assert.equal(lifecycle.current, null); assert.equal(invoked, false);
  assert.equal(await lifecycle.replace(() => { invoked = true; throw new Error("no"); }), "stopped");
  assert.equal(invoked, false);
  const clean = new CollaborationLifecycle(() => {}), retired = lifecycleHandle("retired");
  await clean.replace(() => immediateActivation(retired));
  await assert.rejects(clean.replace(() => immediateActivation(retired)), /Retired/);
  assert.equal(clean.current, null); assert.equal(retired.invalidated, 1);
});

test("close failure still invokes synchronous invalidation and cannot silently allow replacement", async () => {
  const lifecycle = new CollaborationLifecycle(() => {}), first = lifecycleHandle("first");
  first.close = () => { throw new Error("transport cleanup failed"); };
  await lifecycle.replace(() => immediateActivation(first));
  await assert.rejects(lifecycle.replace(() => immediateActivation(lifecycleHandle("next"))), /cleanup failed/);
  assert.equal(first.source, ""); assert.equal(first.invalidated, 1); assert.equal(lifecycle.current, null);
});

test("cancellation and activation failures are terminal without mounting a late handle", async () => {
  const ready = deferred(), views = [], lifecycle = new CollaborationLifecycle(handle => views.push(handle?.name ?? null));
  const first = lifecycle.replace(() => ({ ready: ready.promise, cancel() { throw new Error("cancel failed"); } }));
  await tick(); const second = lifecycle.replace(() => immediateActivation(lifecycleHandle("next")));
  await assert.rejects(second, /cleanup failed/);
  const late = lifecycleHandle("late"); ready.resolve(late); assert.equal(await first, "stopped");
  assert.equal(late.source, ""); assert.deepEqual(views, [null]);
  const failed = new CollaborationLifecycle(() => {});
  await assert.rejects(failed.replace(() => { throw new Error("activation failed"); }), /activation failed/);
  assert.equal(await failed.replace(() => immediateActivation(lifecycleHandle("never"))), "stopped");
});

test("reentrant presentation callbacks cannot skip purge or report a terminal handle as presented", async () => {
  const purge = deferred(), first = lifecycleHandle("first", purge.promise); let replacement, terminal;
  const lifecycle = new CollaborationLifecycle(handle => {
    if (handle === null && !replacement) replacement = lifecycle.replace(() => immediateActivation(lifecycleHandle("reentrant")));
  });
  await lifecycle.replace(() => immediateActivation(first));
  const outer = lifecycle.replace(() => immediateActivation(lifecycleHandle("superseded")));
  await tick(); assert.equal(lifecycle.current, null);
  purge.resolve(); assert.equal(await outer, "superseded"); assert.equal(await replacement, "presented");
  // Disable the null callback's replacement behavior before stopping.
  await lifecycle.stop();
  const stopped = new CollaborationLifecycle(handle => { if (handle) terminal = stopped.stop(); });
  const handle = lifecycleHandle("terminal");
  assert.equal(await stopped.replace(() => immediateActivation(handle)), "stopped");
  await terminal; assert.equal(stopped.current, null); assert.equal(handle.source, "");
});

test("presentation exceptions still clear and retire handles, and stop is idempotent", async () => {
  const handle = lifecycleHandle("failed presentation");
  const lifecycle = new CollaborationLifecycle(current => { if (current) throw new Error("view failed"); });
  await assert.rejects(lifecycle.replace(() => immediateActivation(handle)), /presentation failed/);
  assert.equal(lifecycle.current, null); assert.equal(handle.source, "");
  await lifecycle.stop(); await lifecycle.stop(); assert.equal(handle.closed, 1); assert.equal(handle.invalidated, 1);
});

test("active readiness rejection cancels its producer and prevents a replacement factory", async () => {
  const ready = deferred(), lifecycle = new CollaborationLifecycle(() => {}); let cancelled = 0;
  const starting = lifecycle.replace(() => ({ ready: ready.promise, cancel() { cancelled++; } }));
  await tick(); const rejected = assert.rejects(starting, /activation failed/);
  ready.reject(new Error("readiness failed")); await rejected;
  assert.equal(cancelled, 1); assert.equal(lifecycle.current, null);
  assert.equal(await lifecycle.replace(() => { throw new Error("must not run"); }), "stopped");
});

test("a failing hide callback cannot prevent transport close and source invalidation", async () => {
  const handle = lifecycleHandle("hidden");
  const lifecycle = new CollaborationLifecycle(current => { if (current === null) throw new Error("hide failed"); });
  await lifecycle.replace(() => immediateActivation(handle));
  await assert.rejects(lifecycle.stop(), /cleanup failed/);
  assert.equal(lifecycle.current, null); assert.equal(handle.closed, 1); assert.equal(handle.source, "");
  assert.equal(await lifecycle.replace(() => { throw new Error("must not run"); }), "stopped");
});

test("lifecycle stop composes with the real C2 session's synchronous redaction and awaited purge", async () => {
  const purge = deferred(); let closed = 0, finished = false;
  const persistence = {port:{read:async()=>null,write:async()=>{},purge:()=>purge.promise},record:(snapshot,pending,head)=>({snapshot,pending,head,scope:{account:epoch,workspace:epoch,note:epoch,epoch}})};
  const {session} = client(persistence); ready(session); await tick();
  session.replica.edit({from:0,to:0,insert:"Local "}); await tick();
  assert.ok(session.replica.body.length > 0); assert.ok(session.replica.undo.undoStack.length > 0);
  const handle = {session,close(){closed++;},invalidate:()=>session.invalidate()};
  const lifecycle = new CollaborationLifecycle(() => {});
  await lifecycle.replace(() => immediateActivation(handle));
  const stopping = lifecycle.stop().then(()=>{finished=true;});
  assert.equal(closed,1); assert.equal(session.status.phase,"permission-lost");
  assert.equal(session.replica.body.length,0); assert.equal(session.replica.title.length,0);
  assert.equal(session.replica.undo.undoStack.length,0); assert.equal(lifecycle.current,null);
  await tick(); assert.equal(finished,false); purge.resolve(); await stopping;
  assert.equal(finished,true);
});

async function factoryReentryProbe(Lifecycle, mode) {
  const ready=deferred(), purge=deferred(), views=[];
  let cancelled=0, completed=false, nextStarted=false, reentrant;
  const lifecycle=new Lifecycle(handle=>views.push(handle?.name ?? null));
  const late=lifecycleHandle('late',purge.promise), next=lifecycleHandle('next');
  const first=lifecycle.replace(()=>{
    reentrant=(mode==='stop' ? lifecycle.stop() : lifecycle.replace(()=>{
      nextStarted=true;return immediateActivation(next);
    })).then(value=>{completed=true;return value;});
    return {ready:ready.promise,cancel(){cancelled++;}};
  });
  await tick();
  const beforeReady={completed,nextStarted,current:lifecycle.current?.name ?? null};
  ready.resolve(late);await tick();
  const beforePurge={completed,nextStarted,current:lifecycle.current?.name ?? null,source:late.source};
  purge.resolve();const result=await first;await reentrant;
  const observed={beforeReady,beforePurge,result,cancelled,closed:late.closed,invalidated:late.invalidated,views:[...views]};
  await lifecycle.stop();return observed;
}

test('synchronous start-factory stop owns and cancels the producer and awaits its late purge',async()=>{
  const result=await factoryReentryProbe(CollaborationLifecycle,'stop');
  assert.deepEqual(result.beforeReady,{completed:false,nextStarted:false,current:null});
  assert.deepEqual(result.beforePurge,{completed:false,nextStarted:false,current:null,source:''});
  assert.equal(result.result,'stopped');assert.equal(result.cancelled,1);
  assert.equal(result.closed,1);assert.equal(result.invalidated,1);assert.deepEqual(result.views,[null]);
});

test('synchronous start-factory replacement cannot start or present before the old producer and purge settle',async()=>{
  const result=await factoryReentryProbe(CollaborationLifecycle,'replace');
  assert.deepEqual(result.beforeReady,{completed:false,nextStarted:false,current:null});
  assert.deepEqual(result.beforePurge,{completed:false,nextStarted:false,current:null,source:''});
  assert.equal(result.result,'superseded');assert.equal(result.cancelled,1);
  assert.equal(result.closed,1);assert.equal(result.invalidated,1);assert.deepEqual(result.views,[null,'next']);
});

test('late-registration mutation control reproduces premature teardown and replacement from the review',async()=>{
  const stop=await factoryReentryProbe(LateRegisteredLifecycle,'stop');
  const replace=await factoryReentryProbe(LateRegisteredLifecycle,'replace');
  assert.equal(stop.beforeReady.completed,true);
  assert.equal(stop.beforePurge.completed,true);
  assert.equal(replace.beforeReady.nextStarted,true);
  assert.equal(replace.beforePurge.current,'next');
});

test('factory reentry followed by a synchronous throw settles both ownership gates without starting a replacement',async()=>{
  for(const mode of ['stop','replace']) {
    let reentrant,nextStarted=false;
    const lifecycle=new CollaborationLifecycle(()=>{});
    const first=lifecycle.replace(()=>{
      reentrant=(mode==='stop'?lifecycle.stop():lifecycle.replace(()=>{
        nextStarted=true;return immediateActivation(lifecycleHandle('never'));
      })).then(()=>({ok:true}),()=>({ok:false}));
      throw new Error('factory failed after reentry');
    });
    await assert.rejects(first,/activation failed/);
    assert.deepEqual(await reentrant,{ok:false});assert.equal(nextStarted,false);
    assert.equal(lifecycle.current,null);
    assert.equal(await lifecycle.replace(()=>{throw new Error('never');}),'stopped');
  }
});

test('factory reentry followed by rejected readiness cancels exactly once and completes without a deadlock',async()=>{
  for(const mode of ['stop','replace']) {
    let reentrant,cancelled=0;
    const views=[],lifecycle=new CollaborationLifecycle(handle=>views.push(handle?.name ?? null));
    const next=lifecycleHandle('next');
    const first=lifecycle.replace(()=>{
      reentrant=mode==='stop'?lifecycle.stop():lifecycle.replace(()=>immediateActivation(next));
      return {ready:Promise.reject(new Error('readiness failed')),cancel(){cancelled++;}};
    });
    assert.equal(await first,mode==='stop'?'stopped':'superseded');await reentrant;
    assert.equal(cancelled,1);assert.deepEqual(views,mode==='stop'?[null]:[null,'next']);
    await lifecycle.stop();
  }
});

test('deferred cancellation failure during factory reentry still waits for late handle purge before rejection',async()=>{
  const ready=deferred(),purge=deferred(),late=lifecycleHandle('late',purge.promise);
  let replacement,finished=false,cancelled=0,nextStarted=false;
  const lifecycle=new CollaborationLifecycle(()=>{});
  const first=lifecycle.replace(()=>{
    replacement=lifecycle.replace(()=>{
      nextStarted=true;return immediateActivation(lifecycleHandle('never'));
    }).then(()=>{finished=true;return 'success';},()=>{finished=true;return 'failed';});
    return {ready:ready.promise,cancel(){cancelled++;throw new Error('cancellation failed');}};
  });
  const denied=assert.rejects(first,/cancellation failed/);
  await tick();assert.equal(finished,false);assert.equal(nextStarted,false);
  ready.resolve(late);await tick();assert.equal(late.source,'');assert.equal(finished,false);
  purge.resolve();await denied;assert.equal(await replacement,'failed');
  assert.equal(cancelled,1);assert.equal(late.closed,1);assert.equal(late.invalidated,1);
  assert.equal(lifecycle.current,null);assert.equal(nextStarted,false);
});

test('atomic source batch validates every patch before mutation and creates one local undo unit',()=>{
  const replica=new SourceReplica();replica.merge(seed('Alpha\r\n\r\nBeta'));
  let updates=0;replica.doc.on('update',()=>updates++);
  assert.equal(replica.editBatch([{from:9,to:13,insert:'BETA'},{from:0,to:5,insert:'ALPHA'}]),true);
  assert.equal(replica.body.toString(),'ALPHA\r\n\r\nBETA');assert.equal(updates,1);
  assert.equal(replica.undo.undoStack.length,1);replica.undo.undo();
  assert.equal(replica.body.toString(),'Alpha\r\n\r\nBeta');replica.undo.redo();
  assert.equal(replica.body.toString(),'ALPHA\r\n\r\nBETA');
});

test('invalid scalar, overlapping, ambiguous and over-capacity batches never partially apply',()=>{
  const initial='A👩 Cafe\u0301\r\nBeta',replica=new SourceReplica();replica.merge(seed(initial));
  const bad=[
    [{from:0,to:1,insert:'X'},{from:2,to:2,insert:'broken'}],
    [{from:0,to:1,insert:'X'},{from:3,to:3,insert:'\ud800'}],
    [{from:0,to:3,insert:'X'},{from:1,to:3,insert:'Y'}],
    [{from:0,to:0,insert:'X'},{from:0,to:0,insert:'Y'}],
    [{from:0,to:1,insert:'X'},{from:4.5,to:5,insert:'Y'}],
    [{from:0,to:1,insert:'X'},{from:-1,to:0,insert:'Y'}],
    [{from:0,to:1,insert:'X'},{from:5,to:4,insert:'Y'}],
    Array.from({length:129},()=>({from:0,to:0,insert:'X'})),
  ];
  const state=Y.encodeStateAsUpdate(replica.doc);
  for(const edits of bad){assert.throws(()=>replica.editBatch(edits));assert.equal(replica.body.toString(),initial);}
  assert.deepEqual(Y.encodeStateAsUpdate(replica.doc),state);assert.equal(replica.undo.undoStack.length,0);
});

test('no-op batches preserve CRDT identity and title batches stay within the title root',()=>{
  const replica=new SourceReplica();replica.merge(seed('Body'));
  const state=Y.encodeStateAsUpdate(replica.doc);
  assert.equal(replica.editBatch([]),false);
  assert.equal(replica.editBatch([{from:0,to:4,insert:'Body'}]),false);
  assert.deepEqual(Y.encodeStateAsUpdate(replica.doc),state);assert.equal(replica.undo.undoStack.length,0);
  assert.equal(replica.editBatch([{from:0,to:1,insert:'s'},{from:8,to:9,insert:'C'}],'title'),true);
  assert.equal(replica.title.toString(),'synthetiC');assert.equal(replica.body.toString(),'Body');
  assert.deepEqual([...replica.doc.share.keys()].sort(),['body','title']);
});

test('anchored multi-patch formatting preserves exact BOM frontmatter mixed seams wiki and unsupported neighbors',()=>{
  const prefix='\ufeff---\r\nlabel: Cafe\u0301\r\n---\r\n\r\n',word='👩‍💻 Alpha',suffix='\r\n\r\n[[Wiki|별]]\n<Component />\rLast';
  const replica=new SourceReplica();replica.merge(seed(prefix+word+suffix));
  const from=prefix.length,to=from+word.length;
  const plan=new AnchoredSourceTransaction(replica,[{from:to,to,insert:'**'},{from,to:from,insert:'**'}],[{from,to}]);
  assert.equal(plan.apply(),true);assert.equal(replica.body.toString(),prefix+'**'+word+'**'+suffix);
  assert.equal(plan.apply(),false);assert.equal(replica.undo.undoStack.length,1);
  replica.undo.undo();assert.equal(replica.body.toString(),prefix+word+suffix);
});

test('anchored patches rebase through remote edits outside their read set, including within one block',()=>{
  const initial=seed('Alpha and Beta\r\n\r\nTail'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const caret=a.anchor(12);
  const plan=new AnchoredSourceTransaction(a,[{from:10,to:14,insert:'BETA'}],[{from:10,to:14}]);
  b.edit({from:0,to:5,insert:'Longer alpha'});a.merge(Y.encodeStateAsUpdate(b.doc));
  assert.equal(plan.apply(),true);assert.equal(a.body.toString(),'Longer alpha and BETA\r\n\r\nTail');
  assert.equal(a.resolve(caret),17);
});

test('a conflicting patch rejects the entire transaction without updating other valid patches or undo history',()=>{
  const initial=seed('Alpha\r\n\r\nBeta'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const plan=new AnchoredSourceTransaction(a,[{from:0,to:5,insert:'ALPHA'},{from:9,to:13,insert:'BETA'}]);
  b.edit({from:1,to:2,insert:'x'});a.merge(Y.encodeStateAsUpdate(b.doc));
  const state=Y.encodeStateAsUpdate(a.doc),source=a.body.toString();
  assert.equal(plan.apply(),false);assert.equal(plan.apply(),false);
  assert.equal(a.body.toString(),source);assert.deepEqual(Y.encodeStateAsUpdate(a.doc),state);
  assert.equal(a.undo.undoStack.length,0);
});

test('declared structural read dependencies reject changes outside edited ranges and block deletion',()=>{
  for(const edit of [{from:0,to:5,insert:'Other'},{from:0,to:14,insert:''}]) {
    const initial=seed('Alpha and Beta'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
    const plan=new AnchoredSourceTransaction(a,[{from:10,to:10,insert:'**'},{from:14,to:14,insert:'**'}],[{from:0,to:14}]);
    b.edit(edit);a.merge(Y.encodeStateAsUpdate(b.doc));const before=a.body.toString();
    assert.equal(plan.apply(),false);assert.equal(a.body.toString(),before);assert.equal(a.undo.undoStack.length,0);
  }
});

test('concurrent insertion at a captured point rejects observed stale intent rather than swallowing peer text',()=>{
  const initial=seed('Alpha'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const plan=new AnchoredSourceTransaction(a,[{from:2,to:2,insert:'Local'}]);
  b.edit({from:2,to:2,insert:'Remote'});a.merge(Y.encodeStateAsUpdate(b.doc));
  assert.equal(plan.apply(),false);assert.equal(a.body.toString(),'AlRemotepha');
});

test('independent concurrent same-block transactions converge and local batch undo retains remote changes',()=>{
  const initial=seed('Alpha and Beta'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const left=new AnchoredSourceTransaction(a,[{from:0,to:0,insert:'**'},{from:5,to:5,insert:'**'}],[{from:0,to:5}]);
  const right=new AnchoredSourceTransaction(b,[{from:10,to:14,insert:'BETA'}]);
  assert.equal(left.apply(),true);assert.equal(right.apply(),true);
  const ua=Y.encodeStateAsUpdate(a.doc),ub=Y.encodeStateAsUpdate(b.doc);a.merge(ub);b.merge(ua);
  assert.equal(a.body.toString(),b.body.toString());assert.equal(a.body.toString(),'**Alpha** and BETA');
  a.undo.undo();assert.equal(a.body.toString(),'Alpha and BETA');a.undo.redo();
  assert.equal(a.body.toString(),'**Alpha** and BETA');
});

test('plan input is captured immutably and disposed replicas cannot accept pending transactions',()=>{
  const replica=new SourceReplica();replica.merge(seed('Alpha'));
  const edits=[{from:0,to:5,insert:'ALPHA'}],reads=[{from:0,to:5}];
  const plan=new AnchoredSourceTransaction(replica,edits,reads);edits[0].insert='WRONG';reads[0].to=0;
  assert.equal(plan.apply(),true);assert.equal(replica.body.toString(),'ALPHA');
  const pending=new AnchoredSourceTransaction(replica,[{from:0,to:5,insert:'Later'}]);replica.destroy();
  assert.equal(pending.apply(),false);assert.throws(()=>replica.editBatch([{from:0,to:0,insert:'x'}]),/disposed/);
});

test('source changed by a reentrant transaction listener is not overwritten by stale projection offsets',()=>{
  const replica=new SourceReplica();replica.merge(seed('Alpha'));
  const listener=()=>{replica.doc.off('beforeTransaction',listener);replica.body.insert(0,'Remote ');};
  replica.doc.on('beforeTransaction',listener);
  assert.equal(replica.editBatch([{from:0,to:5,insert:'ALPHA'}]),false);
  assert.equal(replica.body.toString(),'Remote Alpha');
});

test('remote deletion collapsing separate insertion anchors rejects the entire rebased batch',()=>{
  const initial=seed('ABCD'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const plan=new AnchoredSourceTransaction(a,[{from:1,to:1,insert:'x'},{from:3,to:3,insert:'y'}]);
  b.edit({from:1,to:3,insert:''});a.merge(Y.encodeStateAsUpdate(b.doc));
  const state=Y.encodeStateAsUpdate(a.doc);
  assert.equal(plan.apply(),false);assert.equal(a.body.toString(),'AD');
  assert.deepEqual(Y.encodeStateAsUpdate(a.doc),state);assert.equal(a.undo.undoStack.length,0);
});

test('source read guards reject malformed scalar ranges and excessive dependencies before mutation',()=>{
  const replica=new SourceReplica();replica.merge(seed('👩 Alpha'));
  assert.throws(()=>new AnchoredSourceTransaction(replica,[],[{from:1,to:2}]));
  assert.throws(()=>new AnchoredSourceTransaction(replica,[],[{from:4,to:3}]));
  assert.throws(()=>new AnchoredSourceTransaction(replica,[],Array.from({length:129},()=>({from:0,to:0}))));
  assert.equal(replica.body.toString(),'👩 Alpha');assert.equal(replica.undo.undoStack.length,0);
});

test('legacy source slices accept no-ops but propagate a transaction-listener conflict',()=>{
  const replica=new SourceReplica();replica.merge(seed('Alpha'));
  const slice=new SourceSlice(replica,0,5),state=Y.encodeStateAsUpdate(replica.doc);
  assert.equal(slice.apply('Alpha',{from:0,to:5,insert:'Alpha'}),true);
  assert.deepEqual(Y.encodeStateAsUpdate(replica.doc),state);
  const listener=()=>{replica.doc.off('beforeTransaction',listener);replica.body.insert(0,'Remote ');};
  replica.doc.on('beforeTransaction',listener);
  assert.equal(slice.apply('Alpha',{from:0,to:5,insert:'ALPHA'}),false);
  assert.equal(replica.body.toString(),'Remote Alpha');
});

function reentrantPeerMerge(replica, update) {
  const merge=()=>{replica.doc.off('beforeTransaction',merge);replica.merge(update);};
  replica.doc.on('beforeTransaction',merge);
}

test('rejected anchored batch preserves a beforeTransaction peer merge without local undo pollution',()=>{
  const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}],[{from:0,to:4}]);
  b.edit({from:0,to:4,insert:'READ'});
  const origins=[];a.doc.on('update',(_,origin)=>origins.push(origin));
  reentrantPeerMerge(a,Y.encodeStateAsUpdate(b.doc));
  assert.equal(plan.apply(),false);assert.equal(a.body.toString(),'READ | target');
  assert.equal(a.undo.undoStack.length,0);assert.deepEqual(origins,[a.remoteOrigin]);
  a.undo.undo();a.undo.redo();assert.equal(a.body.toString(),'READ | target');
});

test('reentrant peer merge retains legitimate local undo and redo history rather than clearing it',()=>{
  for(const undone of [false,true]) {
    const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
    a.edit({from:13,to:13,insert:'!'});if(undone)a.undo.undo();
    const stack=undone?a.undo.redoStack:a.undo.undoStack,item=stack[0];
    const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}],[{from:0,to:4}]);
    b.edit({from:0,to:4,insert:'READ'});reentrantPeerMerge(a,Y.encodeStateAsUpdate(b.doc));
    assert.equal(plan.apply(),false);assert.equal(stack.length,1);assert.equal(stack[0],item);
    if(undone){a.undo.redo();assert.equal(a.body.toString(),'READ | target!');a.undo.undo();}
    else {a.undo.undo();assert.equal(a.body.toString(),'READ | target');a.undo.redo();}
    assert.equal(a.body.toString(),undone?'READ | target':'READ | target!');
  }
});

test('remote title and net-identical body updates during admission cannot be captured with a valid local batch',()=>{
  for(const kind of ['title','net-identical']) {
    const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
    const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}]);
    if(kind==='title')b.edit({from:0,to:9,insert:'Peer title'},'title');
    else {b.edit({from:0,to:4,insert:'READ'});b.edit({from:0,to:4,insert:'read'});}
    reentrantPeerMerge(a,Y.encodeStateAsUpdate(b.doc));
    assert.equal(plan.apply(),false);assert.equal(a.body.toString(),'read | target');
    assert.equal(a.undo.undoStack.length,0);
    if(kind==='title')assert.equal(a.title.toString(),'Peer title');
    const fresh=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}]);
    assert.equal(fresh.apply(),true);assert.equal(a.undo.undoStack.length,1);
    a.undo.undo();assert.equal(a.body.toString(),'read | target');
    if(kind==='title')assert.equal(a.title.toString(),'Peer title');
  }
});

test('valid batch and a concurrent remote merge during observer cleanup retain separate undo origins',()=>{
  const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  b.edit({from:0,to:4,insert:'READ'});
  const origins=[];a.doc.on('update',(_,origin)=>origins.push(origin));
  const merge=transaction=>{
    if(transaction.origin!==a.localOrigin)return;
    a.doc.off('beforeObserverCalls',merge);a.merge(Y.encodeStateAsUpdate(b.doc));
  };
  a.doc.on('beforeObserverCalls',merge);
  const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}]);
  assert.equal(plan.apply(),true);assert.equal(a.body.toString(),'READ | TARGET');
  assert.equal(a.undo.undoStack.length,1);
  assert.equal(origins.filter(origin=>origin===a.localOrigin).length,1);
  assert.equal(origins.filter(origin=>origin===a.remoteOrigin).length,1);
  a.undo.undo();assert.equal(a.body.toString(),'READ | target');a.undo.redo();
  assert.equal(a.body.toString(),'READ | TARGET');
});

test('read-set failure before admission emits no local transaction and preserves existing undo',()=>{
  const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  a.edit({from:13,to:13,insert:'!'});const item=a.undo.undoStack[0];
  const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}],[{from:0,to:4}]);
  b.edit({from:0,to:4,insert:'READ'});a.merge(Y.encodeStateAsUpdate(b.doc));
  let starts=0;a.doc.on('beforeTransaction',()=>starts++);
  assert.equal(plan.apply(),false);assert.equal(starts,0);
  assert.equal(a.undo.undoStack.length,1);assert.equal(a.undo.undoStack[0],item);
  a.undo.undo();assert.equal(a.body.toString(),'READ | target');a.undo.redo();
  assert.equal(a.body.toString(),'READ | target!');
});

test('batch admission cannot promote a host-owned transaction and successful standalone edits remain locally tracked',()=>{
  const a=new SourceReplica();a.merge(seed('read | target'));
  for(const origin of [a.remoteOrigin,a.localOrigin,{}]) {
    let applied;
    a.doc.transact(()=>{applied=a.editBatch([{from:7,to:13,insert:'TARGET'}]);},origin);
    assert.equal(applied,false);assert.equal(a.body.toString(),'read | target');assert.equal(a.undo.undoStack.length,0);
  }
  const origins=[];a.doc.on('update',(_,origin)=>origins.push(origin));
  assert.equal(a.editBatch([{from:7,to:13,insert:'TARGET'}]),true);
  assert.deepEqual(origins,[a.localOrigin]);assert.equal(a.undo.undoStack.length,1);
});

test('local-admission origin mutation control fails the peer-preserving undo regression like the original',()=>{
  const initial=seed('read | target'),a=new LocalAdmissionReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  const plan=new AnchoredSourceTransaction(a,[{from:7,to:13,insert:'TARGET'}],[{from:0,to:4}]);
  b.edit({from:0,to:4,insert:'READ'});reentrantPeerMerge(a,Y.encodeStateAsUpdate(b.doc));
  assert.equal(plan.apply(),false);assert.equal(a.body.toString(),'READ | target');
  assert.throws(()=>assert.equal(a.undo.undoStack.length,0),assert.AssertionError);
  a.undo.undo();assert.equal(a.body.toString(),'read | target');
  a.undo.redo();assert.equal(a.body.toString(),'READ | target');
});

test('reentrant remote admission is exposed to the session but never queued as a local operation',async()=>{
  const {session,frames}=client();ready(session,seed('read | target'));await tick();
  const peer=new SourceReplica();peer.merge(Y.encodeStateAsUpdate(session.replica.doc));
  peer.edit({from:0,to:4,insert:'READ'});
  const plan=new AnchoredSourceTransaction(session.replica,[{from:7,to:13,insert:'TARGET'}],[{from:0,to:4}]);
  reentrantPeerMerge(session.replica,Y.encodeStateAsUpdate(peer.doc));
  assert.equal(plan.apply(),false);await tick();assert.equal(session.replica.body.toString(),'READ | target');
  assert.equal(session.status.pending,0);assert.equal(frames.filter(frame=>frame.type==='update').length,0);
  assert.equal(session.replica.undo.undoStack.length,0);
});

test('declined owned admission restores remote attribution even if an earlier listener changed its origin',()=>{
  const initial=seed('read | target'),a=new SourceReplica(),b=new SourceReplica();a.merge(initial);b.merge(initial);
  b.edit({from:0,to:4,insert:'READ'});
  const listener=transaction=>{
    a.doc.off('beforeTransaction',listener);transaction.origin=a.localOrigin;a.merge(Y.encodeStateAsUpdate(b.doc));
  };
  a.doc.on('beforeTransaction',listener);
  assert.equal(a.editBatch([{from:7,to:13,insert:'TARGET'}]),false);
  assert.equal(a.undo.undoStack.length,0);a.undo.undo();assert.equal(a.body.toString(),'READ | target');
});

// === C2 offline outbox, honest sync-state, multi-tab leases and default-OFF guard ===

function outboxScope(overrides = {}) {
  return {
    account: "00000000-0000-4000-8000-000000000101",
    workspace: "00000000-0000-4000-8000-000000000102",
    note: "00000000-0000-4000-8000-000000000103",
    epoch,
    ...overrides,
  };
}

function makeFakeIdbFactory(backing = new Map()) {
  const stores = new Map();
  const ensureStore = (name) => {
    let map = stores.get(name);
    if (!map) {
      map = backing;
      stores.set(name, map);
    }
    return map;
  };
  return {
    open(dbName) {
      const request = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const objectStores = new Set();
        const db = {
          name: dbName,
          objectStoreNames: { contains: (name) => objectStores.has(name) },
          createObjectStore(name) {
            objectStores.add(name);
            ensureStore(name);
          },
          close() {},
          transaction(storeName) {
            const map = ensureStore(storeName);
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              aborted: false,
              pendingOps: 0,
              abort() {
                if (tx.aborted) return;
                tx.aborted = true;
                queueMicrotask(() => tx.onabort?.());
              },
              maybeComplete() {
                if (!tx.aborted && tx.pendingOps === 0) {
                  queueMicrotask(() => {
                    if (!tx.aborted) tx.oncomplete?.();
                  });
                }
              },
              objectStore() {
                return {
                  transaction: tx,
                  get(recordKey) {
                    const req = { result: undefined, onsuccess: null };
                    tx.pendingOps++;
                    queueMicrotask(() => {
                      if (tx.aborted) return;
                      req.result = map.has(recordKey) ? structuredClone(map.get(recordKey)) : undefined;
                      req.onsuccess?.();
                      tx.pendingOps--;
                      tx.maybeComplete();
                    });
                    return req;
                  },
                  put(value, recordKey) {
                    tx.pendingOps++;
                    queueMicrotask(() => {
                      if (tx.aborted) return;
                      map.set(recordKey, structuredClone(value));
                      tx.pendingOps--;
                      tx.maybeComplete();
                    });
                  },
                  delete(recordKey) {
                    tx.pendingOps++;
                    queueMicrotask(() => {
                      if (tx.aborted) return;
                      map.delete(recordKey);
                      tx.pendingOps--;
                      tx.maybeComplete();
                    });
                  },
                  openCursor() {
                    const req = { result: null, onsuccess: null };
                    const entries = [...map.entries()];
                    let idx = 0;
                    tx.pendingOps++;
                    const step = () => {
                      if (tx.aborted) return;
                      if (idx >= entries.length) {
                        req.result = null;
                        req.onsuccess?.();
                        tx.pendingOps--;
                        tx.maybeComplete();
                        return;
                      }
                      const [entryKey, entryVal] = entries[idx++];
                      req.result = {
                        key: entryKey,
                        value: structuredClone(entryVal),
                        delete() {
                          map.delete(entryKey);
                        },
                        continue() {
                          queueMicrotask(step);
                        },
                      };
                      req.onsuccess?.();
                    };
                    queueMicrotask(step);
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

function makeDeltaPayload(text) {
  const replica = new SourceReplica();
  replica.merge(seed());
  let captured = null;
  replica.doc.on("update", (update, origin) => {
    if (origin === replica.localOrigin) captured = update;
  });
  replica.edit({ from: 0, to: 0, insert: text });
  replica.destroy();
  return encodeBytes(captured);
}

test("default-OFF feature guard blocks outbox/leases by default, gates awareness behind a strict boolean flag, and never lets presence enter the durable outbox", async () => {
  assert.deepEqual(DEFAULT_COLLABORATION_FLAGS, {
    offlineOutboxEnabled: false,
    multiTabLeaseEnabled: false,
    awarenessEnabled: false,
  });

  const defaultGuard = createCollaborationFeatureGuard();
  assert.deepEqual(
    defaultGuard.canUseOfflineOutbox({ role: "owner", writable: true, consented: true }),
    { allowed: false, code: "feature_disabled", reason: "Offline outbox is disabled by default" },
  );
  assert.equal(defaultGuard.canUseMultiTabLease().allowed, false);
  assert.equal(defaultGuard.canPublishAwareness({ role: "owner", writable: true }).allowed, false);
  assert.equal(
    defaultGuard.canPublishAwareness({ role: "owner", writable: true }).code,
    "awareness_blocked",
  );
  assert.equal(
    defaultGuard.canPublishAwareness({ role: "viewer", writable: true }).code,
    "awareness_blocked",
  );

  const awarenessGuard = createCollaborationFeatureGuard({
    offlineOutboxEnabled: true,
    multiTabLeaseEnabled: true,
    awarenessEnabled: true,
  });
  assert.equal(awarenessGuard.flags.awarenessEnabled, true);
  assert.deepEqual(awarenessGuard.canPublishAwareness({ role: "owner", writable: true }), {
    allowed: true,
  });
  assert.deepEqual(awarenessGuard.canPublishAwareness({ role: "editor", writable: true }), {
    allowed: true,
  });
  // Missing write capability never implies permission.
  for (const context of [
    { role: "owner" },
    { role: "editor" },
    { role: "owner", writable: undefined },
    { role: "editor", writable: false },
  ]) {
    assert.equal(awarenessGuard.canPublishAwareness(context).allowed, false);
    assert.equal(awarenessGuard.canPublishAwareness(context).code, "write_forbidden");
  }
  assert.equal(
    awarenessGuard.canPublishAwareness({ role: "viewer", writable: true }).code,
    "awareness_blocked",
  );
  assert.equal(
    createCollaborationFeatureGuard({ awarenessEnabled: "true" }).flags.awarenessEnabled,
    false,
  );

  const enabledGuard = createCollaborationFeatureGuard({
    offlineOutboxEnabled: true,
    multiTabLeaseEnabled: true,
  });
  assert.equal(enabledGuard.flags.awarenessEnabled, false);
  assert.equal(
    enabledGuard.canEnqueueWrite({ role: "viewer", writable: true, consented: true }).code,
    "read_only_viewer",
  );
  assert.equal(
    enabledGuard.canEnqueueWrite({ role: "editor", writable: false, consented: true }).code,
    "write_forbidden",
  );
  assert.equal(
    enabledGuard.canEnqueueWrite({ role: "editor", writable: true, consented: false }).code,
    "consent_required",
  );
  assert.equal(
    enabledGuard.canEnqueueWrite({ role: "editor", writable: true, consented: true }).allowed,
    true,
  );
  for (const guard of [enabledGuard, awarenessGuard]) {
    assert.throws(() => guard.assertAwarenessBlocked({ role: "editor" }), /awareness_blocked/);
    assert.throws(() => guard.assertAwarenessBlocked({ role: "viewer" }), /awareness_blocked/);
  }

  // Coordinator without explicit opt-in guard stays default-OFF.
  const scope = outboxScope();
  const store = new InMemoryOutboxStore();
  const storage = new InMemoryOutboxStorage(scope, operationId(), { check: async () => true, consented: () => true }, store);
  const sent = [];
  const offCoordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId: operationId(),
    role: "owner",
    writable: true,
    consented: () => true,
    storage,
    transport: { sendOperation: async (op) => { sent.push(op); return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 1, canonicalRevision: 1 } }; } },
  });
  await assert.rejects(
    offCoordinator.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Off ") }),
    /feature_disabled/,
  );
  await assert.rejects(offCoordinator.restore(), /disabled by default/);
  assert.equal((await offCoordinator.flush()).skippedReason, "feature_disabled");
  assert.throws(() => offCoordinator.publishAwareness(), /awareness_blocked/);
  assert.equal(sent.length, 0);

  // Even with the live awareness flag enabled, presence must never enter the durable outbox.
  const awarenessCoordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId: operationId(),
    role: "editor",
    writable: true,
    consented: () => true,
    storage,
    guard: awarenessGuard,
    transport: { sendOperation: async () => { throw new Error("must not send"); } },
  });
  assert.equal(awarenessGuard.canPublishAwareness({ role: "editor", writable: true }).allowed, true);
  assert.throws(() => awarenessCoordinator.publishAwareness(), /awareness_blocked/);
  assert.equal(awarenessCoordinator.pendingOperations.length, 0);
  assert.equal(sent.length, 0);

  // Viewer cannot enqueue writes or publish awareness even when outbox flag is ON and writable is erroneously true.
  const viewerCoordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId: operationId(),
    role: "viewer",
    writable: true,
    consented: () => true,
    storage,
    guard: enabledGuard,
    transport: { sendOperation: async () => { throw new Error("must not send"); } },
  });
  assert.equal(viewerCoordinator.state.writable, false);
  await assert.rejects(
    viewerCoordinator.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Viewer ") }),
    /read_only_viewer/,
  );
  assert.throws(() => viewerCoordinator.publishAwareness(), /awareness_blocked/);
});

test("outbox enforces per-note ordering, scope binding, idempotency keys and lossless Markdown payload roundtrip", async () => {
  const scope = outboxScope();
  const replicaId = operationId();
  const idbBacking = new Map();
  const auth = { check: async () => true, consented: () => true };
  const idbStorage = new IndexedDbOutboxStorage(scope, replicaId, auth, makeFakeIdbFactory(idbBacking));
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });

  const richText = "\ufeff---\r\nlabel: Cafe\u0301\r\n---\r\n👩‍💻 [[id:synthetic|별]]\n<Component />\r";
  const initialBytes = seed("Alpha\r\n\r\nBeta");
  const localReplica = new SourceReplica();
  localReplica.merge(initialBytes);
  const deltas = [];
  localReplica.doc.on("update", (u, origin) => {
    if (origin === localReplica.localOrigin) deltas.push(encodeBytes(u));
  });
  localReplica.edit({ from: 0, to: 0, insert: richText });
  localReplica.edit({ from: localReplica.body.length, to: localReplica.body.length, insert: "\r\nTail" });
  const expectedBody = localReplica.body.toString();
  localReplica.destroy();

  const received = [];
  let seq = 0;
  const coordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: idbStorage,
    guard,
    now: () => 1000,
    transport: {
      async sendOperation(op) {
        received.push(op);
        seq++;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: seq, canonicalRevision: seq + 1 } };
      },
    },
  });

  const op1 = operationId();
  const op2 = operationId();
  const first = await coordinator.enqueue({ operationId: op1, payload: deltas[0], baseRevision: 1 });
  assert.equal(first.status, "enqueued");
  assert.equal(first.operation.clientSeq, 1);
  assert.equal(first.state.state, "local_pending");

  // Exact duplicate idempotency key with identical payload is safely ignored.
  const dup = await coordinator.enqueue({ operationId: op1, payload: deltas[0], baseRevision: 1 });
  assert.equal(dup.status, "duplicate_ignored");
  assert.equal(coordinator.pendingOperations.length, 1);

  // Same idempotency key with different payload bytes fails closed.
  await assert.rejects(
    coordinator.enqueue({ operationId: op1, payload: deltas[1], baseRevision: 1 }),
    /Conflicting payload/,
  );

  // Cross-note, stale-epoch, and regressed sequence are rejected before persistence.
  await assert.rejects(
    coordinator.enqueue({ operationId: op2, noteId: operationId(), payload: deltas[1] }),
    /Cross-note/,
  );
  await assert.rejects(
    coordinator.enqueue({ operationId: op2, epoch: operationId(), payload: deltas[1] }),
    /Stale-epoch/,
  );
  await assert.rejects(
    coordinator.enqueue({ operationId: op2, clientSeq: 1, payload: deltas[1] }),
    /Out-of-order/,
  );

  const second = await coordinator.enqueue({ operationId: op2, payload: deltas[1], baseRevision: 1 });
  assert.equal(second.operation.clientSeq, 2);

  // Flush through IndexedDbOutboxStorage and verify lossless server replay.
  const flushed = await coordinator.flush();
  assert.equal(flushed.flushedCount, 2);
  assert.equal(flushed.state.state, "durable_committed");
  assert.equal(flushed.state.durableHeadSeq, 2);
  assert.equal(flushed.state.canonicalRevision, 3);
  assert.equal(flushed.state.indexedRevision, null);
  assert.deepEqual(received.map((op) => op.clientSeq), [1, 2]);
  assert.deepEqual(received.map((op) => op.operationId), [op1, op2]);

  const serverReplica = new SourceReplica();
  serverReplica.merge(initialBytes);
  for (const op of received) {
    serverReplica.merge(decodeBytes(op.payload, 384 * 1024));
  }
  assert.equal(serverReplica.body.toString(), expectedBody);
  serverReplica.destroy();

  // Re-enqueueing already-acked opId is idempotently ignored.
  const afterAckDup = await coordinator.enqueue({ operationId: op1, payload: deltas[0] });
  assert.equal(afterAckDup.status, "duplicate_ignored");

  // Verify purgeReplica cleans only this replica record in IndexedDbOutboxStorage.
  await idbStorage.purgeReplica();
  assert.equal(await idbStorage.load(), null);
});

test("crash/reload/reconnect recovery restores crashed in_flight ops with original operationId and exact order", async () => {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const payload1 = makeDeltaPayload("First ");
  const payload2 = makeDeltaPayload("Second ");
  const op1 = operationId();
  const op2 = operationId();

  // Tab instance 1: enqueue 2 ops, start flush, crash right after `in_flight` is persisted & server committed op1 (lost ack!).
  const serverCommitted = new Map();
  let serverSeq = 0;
  const crashGate = deferred();
  const storage1 = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  const instance1 = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: storage1,
    guard,
    now: () => 2000,
    transport: {
      async sendOperation(op) {
        if (!serverCommitted.has(op.operationId)) {
          serverSeq++;
          serverCommitted.set(op.operationId, {
            operationId: op.operationId,
            serverSeq,
            canonicalRevision: serverSeq + 1,
          });
        }
        crashGate.resolve();
        // Simulate process crash before ack reaches client (never resolves).
        return new Promise(() => {});
      },
    },
  });

  await instance1.enqueue({ operationId: op1, payload: payload1 });
  await instance1.enqueue({ operationId: op2, payload: payload2 });
  void instance1.flush();
  await crashGate.promise;

  // Verify backing store durably recorded op1 as `in_flight` before crash.
  const persistedBeforeCrash = [...backing.records.values()][0];
  assert.equal(persistedBeforeCrash.entries[0].status, "in_flight");
  assert.equal(persistedBeforeCrash.entries[0].operation.operationId, op1);
  assert.equal(persistedBeforeCrash.entries[1].status, "pending");

  // Reload: new coordinator over the same backing store recovers `in_flight` -> `pending` with exact op1 ID.
  const storage2 = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  const replayedIds = [];
  let offlineOnce = true;
  const instance2 = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: storage2,
    guard,
    now: () => 3000,
    online: false,
    transport: {
      async sendOperation(op) {
        replayedIds.push(op.operationId);
        if (offlineOnce) {
          offlineOnce = false;
          return { kind: "retryable_error", offline: true, reason: "network dropped" };
        }
        if (!serverCommitted.has(op.operationId)) {
          serverSeq++;
          serverCommitted.set(op.operationId, {
            operationId: op.operationId,
            serverSeq,
            canonicalRevision: serverSeq + 1,
          });
        }
        return { kind: "acked", receipt: serverCommitted.get(op.operationId) };
      },
    },
  });

  const restoredState = await instance2.restore();
  assert.equal(restoredState.state, "offline");
  assert.equal(restoredState.pendingCount, 2);
  assert.deepEqual(
    instance2.pendingOperations.map((o) => [o.clientSeq, o.operationId]),
    [[1, op1], [2, op2]],
  );

  // Reconnect -> transient retryable offline error -> reconnect -> idempotent replay finishes cleanly.
  assert.equal(instance2.markReconnecting().state, "reconnecting");
  assert.equal(instance2.markReconnected(true).state, "local_pending");
  const retryResult = await instance2.flush();
  assert.equal(retryResult.flushedCount, 0);
  assert.equal(retryResult.state.state, "offline");

  assert.equal(instance2.markReconnecting().state, "reconnecting");
  assert.equal(instance2.markReconnected(true).state, "local_pending");
  const finalResult = await instance2.flush();
  assert.equal(finalResult.flushedCount, 2);
  assert.equal(finalResult.state.state, "durable_committed");
  assert.equal(finalResult.state.durableHeadSeq, 2);
  assert.equal(finalResult.state.canonicalRevision, 3);
  assert.deepEqual(replayedIds, [op1, op1, op2]);
  assert.equal(serverCommitted.size, 2, "idempotent replay must not duplicate op1 on server");
});

test("honest sync-state reducer distinguishes all 7 states without conflating durable commit and indexing", () => {
  let state = createInitialSyncState({ epoch, noteId: outboxScope().note, writable: true, online: true });
  assert.equal(state.state, "durable_committed");
  assert.equal(state.indexedRevision, null);
  assert.equal(state.awareness, "disabled");
  assert.equal(
    createInitialSyncState({ epoch, noteId: outboxScope().note, awareness: "live" }).awareness,
    "live",
  );

  state = reduceSyncState(state, { type: "awareness_status", status: "connecting" });
  assert.equal(state.awareness, "connecting");
  state = reduceSyncState(state, { type: "awareness_status", status: "live" });
  assert.equal(state.awareness, "live");
  state = reduceSyncState(state, { type: "awareness_status", status: "disconnected" });
  assert.equal(state.awareness, "disconnected");
  state = reduceSyncState(state, { type: "awareness_status", status: "live" });
  assert.equal(state.awareness, "live");

  state = reduceSyncState(state, { type: "operation_enqueued", pendingCount: 1 });
  assert.equal(state.state, "local_pending");

  state = reduceSyncState(state, { type: "network_offline" });
  assert.equal(state.state, "offline");

  state = reduceSyncState(state, { type: "reconnect_started" });
  assert.equal(state.state, "reconnecting");

  state = reduceSyncState(state, { type: "reconnected", writable: true });
  assert.equal(state.state, "local_pending");

  state = reduceSyncState(state, {
    type: "operation_acked",
    receipt: { operationId: operationId(), serverSeq: 5, canonicalRevision: 6, indexingState: "unknown" },
    remainingPending: 0,
  });
  assert.equal(state.state, "durable_committed");
  assert.equal(state.canonicalRevision, 6);
  assert.equal(state.indexedRevision, null, "durable ack must not claim indexing completed");

  state = reduceSyncState(state, { type: "indexing_started", revision: 6 });
  assert.equal(state.state, "indexing");

  // Stale indexing completion for an older revision does not clear current indexing state.
  state = reduceSyncState(state, { type: "indexing_completed", revision: 5 });
  assert.equal(state.state, "indexing");

  state = reduceSyncState(state, { type: "indexing_completed", revision: 6 });
  assert.equal(state.state, "durable_committed");
  assert.equal(state.indexedRevision, 6);

  // Rejection enters `failed` and preserves rejected operation across reconnects.
  const rejected = {
    operation: {
      operationId: operationId(),
      noteId: outboxScope().note,
      epoch,
      clientSeq: 2,
      baseRevision: 6,
      payload: makeDeltaPayload("Bad "),
      payloadBytes: 1,
      createdAtMs: 100,
    },
    code: "conflict_requires_recovery",
    reason: "Base conflict",
    rejectedAtMs: 200,
    canonicalRevision: 9,
  };
  state = reduceSyncState(state, {
    type: "operation_rejected",
    rejected,
    remainingPending: 0,
    halt: false,
  });
  assert.equal(state.state, "failed");
  assert.equal(state.canonicalRevision, 9);
  assert.equal(state.rejectedOperations.length, 1);

  state = reduceSyncState(state, { type: "network_offline" });
  state = reduceSyncState(state, { type: "reconnected", writable: true });
  assert.equal(state.state, "failed");
  assert.equal(state.rejectedOperations.length, 1);

  // Terminal permission_lost clears sensitive payloads and refuses all further transitions.
  state = reduceSyncState(state, { type: "permission_lost", reason: "Session revoked" });
  assert.equal(state.state, "permission_lost");
  assert.equal(state.writable, false);
  assert.equal(state.rejectedOperations.length, 0);
  assert.equal(state.awareness, "disabled");
  const afterAttempt = reduceSyncState(state, { type: "reconnected", writable: true });
  assert.equal(afterAttempt, state);

  // A late awareness_status(live) cannot undo the epoch_changed awareness reset.
  const epochHalted = reduceSyncState(
    createInitialSyncState({ epoch, noteId: outboxScope().note, awareness: "live" }),
    { type: "epoch_changed", reason: "Epoch rotated" },
  );
  assert.equal(epochHalted.halted, true);
  assert.equal(epochHalted.awareness, "disabled");
  const lateLive = reduceSyncState(epochHalted, { type: "awareness_status", status: "live" });
  assert.equal(lateLive, epochHalted);
  assert.equal(lateLive.awareness, "disabled");
});

test("partial rejected acknowledgement preserves epoch halt and rejects late awareness live", () => {
  const scope = outboxScope();
  const rejectedAt = (clientSeq, code, reason) => ({
    operation: {
      operationId: operationId(),
      noteId: scope.note,
      epoch,
      clientSeq,
      baseRevision: 1,
      payload: makeDeltaPayload("Rejected "),
      payloadBytes: 1,
      createdAtMs: 100 + clientSeq,
    },
    code,
    reason,
    rejectedAtMs: 200 + clientSeq,
  });
  const earlier = rejectedAt(1, "validation_failed", "Invalid payload");
  const duringEpoch = rejectedAt(2, "epoch_changed", "Epoch rotated");

  let state = createInitialSyncState({ epoch, noteId: scope.note, awareness: "live" });
  state = reduceSyncState(state, {
    type: "operation_rejected",
    rejected: earlier,
    remainingPending: 1,
    halt: false,
  });
  assert.equal(state.halted, false);
  assert.equal(state.lastFailureCode, "validation_failed");

  state = reduceSyncState(state, {
    type: "epoch_changed",
    reason: "Epoch rotated",
    rejectedOperations: [duringEpoch],
  });
  assert.equal(state.halted, true);
  assert.equal(state.writable, false);
  assert.equal(state.awareness, "disabled");
  assert.equal(state.rejectedOperations.length, 2);

  const afterPartialAck = reduceSyncState(state, {
    type: "rejected_acknowledged",
    operationId: duringEpoch.operation.operationId,
  });
  assert.equal(afterPartialAck.halted, true);
  assert.equal(afterPartialAck.writable, false);
  assert.equal(afterPartialAck.lastFailureCode, "epoch_changed");
  assert.deepEqual(
    afterPartialAck.rejectedOperations.map((item) => item.operation.operationId),
    [earlier.operation.operationId],
  );

  const lateLive = reduceSyncState(afterPartialAck, {
    type: "awareness_status",
    status: "live",
  });
  assert.equal(lateLive, afterPartialAck);
  assert.equal(lateLive.halted, true);
  assert.equal(lateLive.writable, false);
  assert.equal(lateLive.awareness, "disabled");

  const restored = reduceSyncState(afterPartialAck, {
    type: "restored",
    durableHeadSeq: 0,
    canonicalRevision: 0,
    pendingCount: 0,
    rejectedOperations: [],
    online: true,
    writable: true,
  });
  assert.equal(restored.halted, false);
  assert.equal(
    reduceSyncState(restored, { type: "awareness_status", status: "live" }).awareness,
    "live",
  );

  // Storage failure halts writes but must not suppress awareness status corrections.
  const storageHalted = reduceSyncState(
    createInitialSyncState({ epoch, noteId: scope.note, awareness: "live" }),
    { type: "storage_failed", reason: "Outbox storage failed" },
  );
  assert.equal(storageHalted.halted, true);
  assert.equal(storageHalted.writable, false);
  assert.equal(storageHalted.lastFailureCode, "storage_error");
  assert.equal(storageHalted.awareness, "live");
  const storageDisconnected = reduceSyncState(storageHalted, {
    type: "awareness_status",
    status: "disconnected",
  });
  assert.equal(storageDisconnected.halted, true);
  assert.equal(storageDisconnected.writable, false);
  assert.equal(storageDisconnected.awareness, "disconnected");
});

test("rejected operations stay explicitly recoverable, never overwrite newer canonical source, and block out-of-order sends", async () => {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const storage = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  const sent = [];
  const op1 = operationId();
  const op2 = operationId();
  const payload1 = makeDeltaPayload("Rejected ");
  const payload2 = makeDeltaPayload("Dependent ");

  const coordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage,
    guard,
    now: () => 4000,
    transport: {
      async sendOperation(op) {
        sent.push(op.operationId);
        if (op.operationId === op1) {
          return {
            kind: "rejected",
            code: "conflict_requires_recovery",
            reason: "Server canonical source advanced",
            canonicalRevision: 8,
          };
        }
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 9, canonicalRevision: 10 } };
      },
    },
  });

  const newerCanonical = encodeBytes(seed("Newer canonical server markdown"));
  assert.equal(await coordinator.applyCanonicalSnapshot(newerCanonical, 7, 8), true);
  await coordinator.enqueue({ operationId: op1, payload: payload1, baseRevision: 4 });
  await coordinator.enqueue({ operationId: op2, payload: payload2, baseRevision: 4 });

  const firstFlush = await coordinator.flush();
  assert.equal(firstFlush.flushedCount, 0);
  assert.equal(firstFlush.skippedReason, "rejected_pending");
  assert.equal(firstFlush.state.state, "failed");
  assert.equal(firstFlush.state.canonicalRevision, 8);
  assert.deepEqual(sent, [op1], "op2 must not skip ahead of rejected op1");
  assert.equal(coordinator.snapshot, newerCanonical);

  // Stale canonical snapshot regression is refused (never overwrites newer canonical source).
  assert.equal(await coordinator.applyCanonicalSnapshot(encodeBytes(seed("Stale")), 2, 5), false);
  assert.equal(coordinator.snapshot, newerCanonical);

  // Reload + reconnect preserve the rejected operation and keep `failed` state.
  const reloaded = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    now: () => 5000,
    transport: {
      async sendOperation(op) {
        sent.push(op.operationId);
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 9, canonicalRevision: 10 } };
      },
    },
  });
  const restored = await reloaded.restore();
  assert.equal(restored.state, "failed");
  assert.equal(restored.rejectedOperations.length, 1);
  assert.equal(restored.rejectedOperations[0].operation.payload, payload1);
  assert.equal(reloaded.markReconnected(true).state, "failed");

  // Recovery export and acknowledgement require live authorization.
  await assert.rejects(reloaded.exportRejectedOperations(async () => false), /Recovery authorization/);
  const exported = await reloaded.exportRejectedOperations(async () => true);
  assert.equal(exported.length, 1);
  assert.equal(exported[0].operation.operationId, op1);

  await assert.rejects(reloaded.acknowledgeRejectedOperation(op1, async () => false), /Recovery authorization/);
  const afterAck = await reloaded.acknowledgeRejectedOperation(op1, async () => true);
  assert.equal(afterAck.rejectedOperations.length, 0);
  assert.equal(afterAck.state, "local_pending");

  // Once rejected op1 is explicitly acknowledged, dependent op2 can flush.
  const secondFlush = await reloaded.flush();
  assert.equal(secondFlush.flushedCount, 1);
  assert.equal(secondFlush.state.state, "durable_committed");
  assert.deepEqual(sent, [op1, op2]);
});

test("stale-epoch and permission-lost halt safely without silent overwrite; permission_lost purges account storage", async () => {
  const scope = outboxScope();
  const otherAccountScope = outboxScope({ account: operationId() });
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });

  // Stale epoch halts writes, marks pending ops rejected (recoverable), and blocks replay.
  const epochReplica = operationId();
  const epochStorage = new InMemoryOutboxStorage(scope, epochReplica, auth, backing);
  const epochSent = [];
  const epochCoord = new OfflineOutboxCoordinator({
    scope,
    replicaId: epochReplica,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: epochStorage,
    guard,
    transport: {
      async sendOperation(op) {
        epochSent.push(op.operationId);
        return { kind: "epoch_changed", reason: "Epoch rotated by owner", canonicalRevision: 15 };
      },
    },
  });
  await epochCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Stale1 ") });
  await epochCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Stale2 ") });
  const epochFlush = await epochCoord.flush();
  assert.equal(epochFlush.state.state, "failed");
  assert.equal(epochFlush.state.halted, true);
  assert.equal(epochFlush.state.writable, false);
  assert.equal(epochFlush.state.canonicalRevision, 15);
  assert.equal(epochFlush.state.rejectedOperations.length, 2);
  assert.equal(epochSent.length, 1);
  await assert.rejects(
    epochCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Blocked ") }),
    /halted|write_forbidden/,
  );
  assert.equal((await epochCoord.flush()).skippedReason, "halted");
  assert.equal((await epochCoord.exportRejectedOperations(async () => true)).length, 2);

  // Permission lost purges ALL replicas for `scope.account` while leaving another account intact.
  const otherRep = operationId();
  const otherStorage = new InMemoryOutboxStorage(otherAccountScope, otherRep, auth, backing);
  const otherCoord = new OfflineOutboxCoordinator({
    scope: otherAccountScope,
    replicaId: otherRep,
    role: "owner",
    writable: true,
    consented: () => true,
    storage: otherStorage,
    guard,
    transport: { sendOperation: async () => ({ kind: "retryable_error", offline: true, reason: "offline" }) },
  });
  await otherCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("OtherAccount ") });
  assert.equal(otherCoord.state.awareness, "disabled");

  const revRep = operationId();
  const revStorage = new InMemoryOutboxStorage(scope, revRep, auth, backing);
  const revCoord = new OfflineOutboxCoordinator({
    scope,
    replicaId: revRep,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: revStorage,
    guard,
    transport: {
      async sendOperation() {
        return { kind: "permission_lost", reason: "Grant revoked" };
      },
    },
  });
  await revCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Secret ") });
  const revokedFlush = await revCoord.flush();
  assert.equal(revokedFlush.state.state, "permission_lost");
  assert.equal(revokedFlush.state.writable, false);
  assert.equal(revCoord.pendingOperations.length, 0);
  assert.equal(revCoord.snapshot, "");
  await assert.rejects(revCoord.exportRejectedOperations(async () => true), /permission loss/);

  // Both replicas for `scope.account` were purged, while `otherAccountScope` survived.
  const remainingAccounts = [...backing.records.values()].map((r) => r.scope.account);
  assert.deepEqual(remainingAccounts, [otherAccountScope.account]);
});

test("storage write failure halts fail-closed without sending and corrupted persisted records are rejected", async () => {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const storage = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  let sends = 0;
  const coordinator = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage,
    guard,
    transport: { sendOperation: async () => { sends++; return { kind: "acked", receipt: { operationId: operationId(), serverSeq: 1, canonicalRevision: 1 } }; } },
  });
  backing.failNextSaveError = new Error("quota exceeded");
  await assert.rejects(
    coordinator.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Fail ") }),
    /persistence write failed/,
  );
  assert.equal(coordinator.state.state, "failed");
  assert.equal(coordinator.state.lastFailureCode, "storage_error");
  assert.equal(sends, 0);

  // Corrupted persisted record (payloadBytes mismatch) is rejected by validateOutboxRecord.
  const validPayload = makeDeltaPayload("Valid ");
  assert.throws(() =>
    validateOutboxRecord(
      {
        version: 1,
        scope,
        replicaId,
        nextClientSeq: 2,
        committedServerSeq: 0,
        committedRevision: 0,
        canonicalSnapshot: "",
        entries: [
          {
            operation: {
              operationId: operationId(),
              noteId: scope.note,
              epoch: scope.epoch,
              clientSeq: 1,
              baseRevision: 0,
              payload: validPayload,
              payloadBytes: 99999,
              createdAtMs: 1,
            },
            status: "pending",
            attempts: 0,
          },
        ],
        receipts: [],
      },
      scope,
      replicaId,
    ),
    /byte length mismatch/,
  );
});

test("multi-tab lease fencing prevents duplicate flushes, enforces TTL/fencing expiry, broadcasts opaque invalidations, and supports no-op fallback", async () => {
  const scope = outboxScope();
  const hub = createInMemoryTabHub();
  let clock = 10_000;
  const timers = new Map();
  let nextTimerId = 1;
  const scheduleTimeout = (cb, ms) => {
    const id = nextTimerId++;
    timers.set(id, { cb, at: clock + ms });
    return id;
  };
  const clearScheduledTimeout = (id) => {
    timers.delete(id);
  };

  const tabA = hub.createCoordinator({ tabId: "tab-a", now: () => clock, scheduleTimeout, clearScheduledTimeout });
  const tabB = hub.createCoordinator({ tabId: "tab-b", now: () => clock, scheduleTimeout, clearScheduledTimeout });
  assert.equal(tabA.mode, "web-locks-and-broadcast");

  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true, multiTabLeaseEnabled: true });
  const auth = { check: async () => true, consented: () => true };
  const backing = new InMemoryOutboxStore();
  const repA = operationId();
  const repB = operationId();
  const firstSendStarted = deferred();
  const firstSendRelease = deferred();
  const sentTokens = [];
  let seq = 0;

  const coordA = new OfflineOutboxCoordinator({
    scope,
    replicaId: repA,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, repA, auth, backing),
    tabs: tabA,
    guard,
    now: () => clock,
    flushLeaseTtlMs: 1000,
    transport: {
      async sendOperation(op, leaseToken) {
        sentTokens.push({ tab: "A", op: op.operationId, leaseToken });
        firstSendStarted.resolve();
        await firstSendRelease.promise;
        seq++;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: seq, canonicalRevision: seq + 1 } };
      },
    },
  });
  const coordB = new OfflineOutboxCoordinator({
    scope,
    replicaId: repB,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, repB, auth, backing),
    tabs: tabB,
    guard,
    now: () => clock,
    flushLeaseTtlMs: 1000,
    transport: {
      async sendOperation(op, leaseToken) {
        sentTokens.push({ tab: "B", op: op.operationId, leaseToken });
        seq++;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: seq, canonicalRevision: seq + 1 } };
      },
    },
  });

  await coordA.enqueue({ operationId: operationId(), payload: makeDeltaPayload("TabA ") });
  await coordB.enqueue({ operationId: operationId(), payload: makeDeltaPayload("TabB ") });

  // Concurrent flush: Tab A wins lease (token 1), Tab B is fenced off (`lease_held_by_peer`).
  const flushA = coordA.flush();
  await firstSendStarted.promise;
  const blockedB = await coordB.flush();
  assert.equal(blockedB.flushedCount, 0);
  assert.equal(blockedB.skippedReason, "lease_held_by_peer");
  assert.equal(sentTokens.length, 1);

  firstSendRelease.resolve();
  const resultA = await flushA;
  assert.equal(resultA.flushedCount, 1);
  assert.equal(resultA.leaseFencingToken, 1);

  // After Tab A releases lease, Tab B acquires lease with strictly higher fencing token (2).
  const resultB = await coordB.flush();
  assert.equal(resultB.flushedCount, 1);
  assert.equal(resultB.leaseFencingToken, 2);
  assert.equal(sentTokens.length, 2);

  // Stale lease TTL expiry: Tab A stalls past TTL; expired lease prevents committing late ack.
  const stalledStarted = deferred();
  const stalledRelease = deferred();
  const repStall = operationId();
  const stalledCoord = new OfflineOutboxCoordinator({
    scope,
    replicaId: repStall,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, repStall, auth, backing),
    tabs: tabA,
    guard,
    now: () => clock,
    flushLeaseTtlMs: 200,
    transport: {
      async sendOperation(op) {
        stalledStarted.resolve();
        await stalledRelease.promise;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 99, canonicalRevision: 100 } };
      },
    },
  });
  await stalledCoord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Stalled ") });
  const stalledFlush = stalledCoord.flush();
  await stalledStarted.promise;
  // Advance fake clock past lease TTL and trigger timer.
  clock += 500;
  for (const [id, entry] of [...timers]) {
    if (entry.at <= clock) {
      timers.delete(id);
      entry.cb();
    }
  }
  await tick();
  // Tab B can now immediately acquire a fresh lease with a strictly higher fencing token.
  const takeover = await tabB.tryAcquireFlushLease(`graphstead:outbox:${scope.workspace}:${scope.note}:${scope.epoch}`, 500);
  assert.equal(takeover.acquired, true);
  assert.ok(takeover.lease.fencingToken > 2);
  await takeover.lease.release();

  // Stalled Tab A finishes late -> sees expired lease, refuses to commit revision 100.
  stalledRelease.resolve();
  const stalledResult = await stalledFlush;
  assert.equal(stalledResult.skippedReason, "lease_expired");
  assert.equal(stalledResult.state.canonicalRevision, 0);

  // Cross-tab invalidation propagates permission_lost without leaking any sensitive fields.
  await coordA.handlePermissionLost("Logout");
  await tick();
  assert.equal(coordB.state.state, "permission_lost");
  for (const frame of hub.sentFrames) {
    assert.deepEqual(Object.keys(frame).sort(), ["reason", "senderId", "seq", "type"]);
    const rawFrame = JSON.stringify(frame);
    assert.equal(rawFrame.includes(scope.account), false);
    assert.equal(rawFrame.includes(scope.note), false);
    assert.equal(rawFrame.includes("TabA"), false);
  }
  coordA.close();
  coordB.close();
  stalledCoord.close();
  tabA.close();
  tabB.close();

  // Safe no-op fallback when BroadcastChannel and Web Locks are absent.
  const fallback = new BrowserMultiTabCoordinator({
    tabId: "fallback-tab",
    locks: null,
    channelFactory: null,
    now: () => clock,
    scheduleTimeout,
    clearScheduledTimeout,
  });
  assert.equal(fallback.mode, "noop-fallback");
  const lease1 = await fallback.tryAcquireFlushLease("res:1", 500);
  assert.equal(lease1.acquired, true);
  const overlap = await fallback.tryAcquireFlushLease("res:1", 500);
  assert.equal(overlap.acquired, false);
  assert.equal(overlap.reason, "held_by_peer");
  await lease1.lease.release();
  const lease2 = await fallback.tryAcquireFlushLease("res:1", 500);
  assert.equal(lease2.acquired, true);
  assert.equal(lease2.lease.fencingToken, 2);
  fallback.broadcastInvalidation("permission_lost"); // safe no-op, must not throw
  fallback.close();
  assert.deepEqual(await fallback.tryAcquireFlushLease("res:1"), { acquired: false, reason: "closed" });
});

test("mutation controls prove negative tests catch dropped rejections, skipped multi-tab leases, and relaxed viewer guards", async () => {
  // 1. Mutation control: dropping rejected ops on reconnect is caught.
  let state = createInitialSyncState({ epoch, noteId: outboxScope().note, writable: true, online: true });
  state = reduceSyncState(state, {
    type: "operation_rejected",
    rejected: {
      operation: {
        operationId: operationId(),
        noteId: outboxScope().note,
        epoch,
        clientSeq: 1,
        baseRevision: 0,
        payload: makeDeltaPayload("DropTest "),
        payloadBytes: 1,
        createdAtMs: 1,
      },
      code: "validation_failed",
      reason: "Invalid",
      rejectedAtMs: 2,
    },
    remainingPending: 0,
    halt: false,
  });
  const mutatedAfterReconnect = DropRejectedOnReconnectReducer(state, { type: "reconnected", writable: true });
  assert.throws(() => assert.equal(mutatedAfterReconnect.state, "failed"), assert.AssertionError);
  assert.throws(() => assert.equal(mutatedAfterReconnect.rejectedOperations.length, 1), assert.AssertionError);

  // 2. Mutation control: skipping multi-tab lease acquisition causes duplicate concurrent flush.
  const scope = outboxScope();
  const hub = createInMemoryTabHub();
  const tabA = hub.createCoordinator({ tabId: "mut-a" });
  const tabB = hub.createCoordinator({ tabId: "mut-b" });
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true, multiTabLeaseEnabled: true });
  const auth = { check: async () => true, consented: () => true };
  const backing = new InMemoryOutboxStore();
  const gate = deferred();
  const release = deferred();
  let concurrentSends = 0;
  const rep1 = operationId();
  const rep2 = operationId();
  const mutA = new UnleasedOutboxCoordinator({
    scope,
    replicaId: rep1,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, rep1, auth, backing),
    tabs: tabA,
    guard,
    transport: {
      async sendOperation(op) {
        concurrentSends++;
        gate.resolve();
        await release.promise;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 1, canonicalRevision: 1 } };
      },
    },
  });
  const mutB = new UnleasedOutboxCoordinator({
    scope,
    replicaId: rep2,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, rep2, auth, backing),
    tabs: tabB,
    guard,
    transport: {
      async sendOperation(op) {
        concurrentSends++;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 2, canonicalRevision: 2 } };
      },
    },
  });
  await mutA.enqueue({ operationId: operationId(), payload: makeDeltaPayload("MutA ") });
  await mutB.enqueue({ operationId: operationId(), payload: makeDeltaPayload("MutB ") });
  const flushA = mutA.flush();
  await gate.promise;
  const resB = await mutB.flush();
  assert.throws(() => assert.equal(resB.skippedReason, "lease_held_by_peer"), assert.AssertionError);
  assert.equal(concurrentSends, 2);
  release.resolve();
  await flushA;
  mutA.close();
  mutB.close();
  tabA.close();
  tabB.close();

  // 3. Mutation control: relaxing viewer guard allows viewer writes and is caught by guard assertion.
  const relaxed = RelaxedViewerGuard({ offlineOutboxEnabled: true });
  const viewerDecision = relaxed.canEnqueueWrite({ role: "viewer", writable: true, consented: true });
  assert.throws(() => assert.equal(viewerDecision.allowed, false), assert.AssertionError);
});

test("IndexedDbOutboxStorage enforces authorization double-gates, account-wide purge, byte caps and open failure handling", async () => {
  const scope = outboxScope();
  const otherAccountScope = outboxScope({ account: operationId() });
  const backing = new Map();
  const factory = makeFakeIdbFactory(backing);
  let allowed = true;
  let consent = true;
  const auth = { check: async () => allowed, consented: () => consent };

  const repA = operationId();
  const repB = operationId();
  const repOther = operationId();
  const storeA = new IndexedDbOutboxStorage(scope, repA, auth, factory, "test-outbox-db", 4096);
  const storeB = new IndexedDbOutboxStorage(scope, repB, auth, factory, "test-outbox-db", 4096);
  const storeOther = new IndexedDbOutboxStorage(otherAccountScope, repOther, auth, factory, "test-outbox-db", 4096);

  const sampleRecord = (s, r) => ({
    version: 1,
    scope: s,
    replicaId: r,
    nextClientSeq: 1,
    committedServerSeq: 0,
    committedRevision: 0,
    canonicalSnapshot: "",
    entries: [],
    receipts: [],
  });

  await storeA.save(sampleRecord(scope, repA));
  await storeB.save(sampleRecord(scope, repB));
  await storeOther.save(sampleRecord(otherAccountScope, repOther));
  assert.ok(await storeA.load());
  assert.ok(await storeB.load());
  assert.ok(await storeOther.load());

  // Aggregate byte budget fails closed without erasing existing records.
  const oversized = {
    ...sampleRecord(scope, repA),
    canonicalSnapshot: encodeBytes(new Uint8Array(3500)),
  };
  await assert.rejects(storeA.save(oversized), /Offline storage failed/);

  // Consent loss denies read and purges all records for `scope.account` only.
  consent = false;
  await assert.rejects(storeA.load(), /Offline authorization required/);
  consent = true;
  assert.equal(await storeB.load(), null, "same-account sibling replica must be purged");
  assert.ok(await storeOther.load(), "different account must remain isolated");

  // Revoked authorization check denies and purges the second account too.
  allowed = false;
  await assert.rejects(storeOther.load(), /Offline authorization required/);
  allowed = true;
  const storeOtherFresh = new IndexedDbOutboxStorage(otherAccountScope, repOther, auth, factory, "test-outbox-db", 4096);
  assert.equal(await storeOtherFresh.load(), null);

  // Injected IndexedDB open error fails closed explicitly.
  const broken = new IndexedDbOutboxStorage(scope, operationId(), auth, {
    open() {
      throw new Error("private mode");
    },
  });
  await assert.rejects(broken.load(), /Offline storage unavailable/);
});

test("permission_lost during an in-flight flush persistence failure or stalled transport never resurrects entries or deadlocks", async () => {
  const scope = outboxScope();
  const replicaId = operationId();
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const saveGate = deferred();
  const saveRelease = deferred();
  let saveCalls = 0;
  let purged = 0;

  const racingStorage = {
    async load() {
      return null;
    },
    async save() {
      saveCalls++;
      if (saveCalls === 2) {
        saveGate.resolve();
        await saveRelease.promise;
        throw new Error("revoked during save");
      }
    },
    async purgeAccount() {
      purged++;
    },
    async purgeReplica() {},
  };

  let sends = 0;
  const coord = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: racingStorage,
    guard,
    transport: {
      async sendOperation() {
        sends++;
        return new Promise(() => {});
      },
    },
  });

  await coord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("Race ") });
  const flushing = coord.flush();
  await saveGate.promise;
  // Revoke while flush's in_flight save is still pending; must complete purge immediately without deadlocking.
  await coord.handlePermissionLost("Revoked mid-save");
  assert.equal(purged, 1);
  assert.equal(coord.state.state, "permission_lost");
  assert.equal(coord.pendingOperations.length, 0);

  // Now let the pending save fail; catch handler must NOT resurrect the redacted pending entry.
  saveRelease.resolve();
  const flushOutcome = await flushing;
  assert.equal(flushOutcome.skippedReason, "halted");
  assert.equal(coord.state.state, "permission_lost");
  assert.equal(coord.pendingOperations.length, 0);
  assert.equal(sends, 0);
});

// === PR #65 Round 1 P2 regression and mutation-control tests ===

async function probeEpochDuringStalledFlush(CoordinatorCtor) {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const firstStarted = deferred();
  const firstRelease = deferred();
  const sentSeqs = [];

  const coord = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    now: () => 5000,
    transport: {
      async sendOperation(op) {
        sentSeqs.push(op.clientSeq);
        if (op.clientSeq === 1) {
          firstStarted.resolve();
          await firstRelease.promise;
        }
        return {
          kind: "acked",
          receipt: { operationId: op.operationId, serverSeq: op.clientSeq, canonicalRevision: op.clientSeq + 1 },
        };
      },
    },
  });

  await coord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("OldEpoch1 ") });
  await coord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("OldEpoch2 ") });
  const flushing = coord.flush();
  await firstStarted.promise;

  // Trigger epoch invalidation while op 1 is still in flight; must halt synchronously without waiting for flush.
  let epochResolved = false;
  const epochPromise = coord.handleEpochChanged("Epoch rotated mid-flush", 20).then((s) => {
    epochResolved = true;
    return s;
  });
  await tick();
  const immediateState = coord.state;
  const epochResolvedBeforeSendRelease = epochResolved;

  firstRelease.resolve();
  const flushResult = await flushing;
  await epochPromise;
  const persisted = [...backing.records.values()][0];
  return {
    immediateState,
    epochResolvedBeforeSendRelease,
    sentSeqs,
    flushResult,
    persisted,
  };
}

test("epoch invalidation halts synchronously outside flush mutex and prevents later old-epoch sends (P2-1)", async () => {
  const result = await probeEpochDuringStalledFlush(OfflineOutboxCoordinator);
  assert.equal(result.immediateState.state, "failed");
  assert.equal(result.immediateState.halted, true);
  assert.equal(result.immediateState.writable, false);
  assert.equal(result.immediateState.canonicalRevision, 20);
  assert.equal(result.epochResolvedBeforeSendRelease, true);
  assert.deepEqual(result.sentSeqs, [1], "op 2 must never be transmitted after epoch invalidation");
  assert.equal(result.flushResult.flushedCount, 0);
  assert.equal(result.flushResult.skippedReason, "halted");
  assert.equal(result.persisted.haltedReason, "epoch_changed");
  assert.equal(result.persisted.entries.every((e) => e.status === "rejected"), true);

  // Also verify cross-tab epoch_changed invalidation halts an in-progress flush immediately.
  const scope = outboxScope();
  const hub = createInMemoryTabHub();
  const tabA = hub.createCoordinator({ tabId: "epoch-tab-a" });
  const tabB = hub.createCoordinator({ tabId: "epoch-tab-b" });
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const started = deferred();
  const release = deferred();
  const sent = [];
  const repA = operationId();
  const coordA = new OfflineOutboxCoordinator({
    scope,
    replicaId: repA,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, repA, auth, backing),
    tabs: tabA,
    guard,
    transport: {
      async sendOperation(op) {
        sent.push(op.clientSeq);
        if (op.clientSeq === 1) {
          started.resolve();
          await release.promise;
        }
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: op.clientSeq, canonicalRevision: op.clientSeq + 1 } };
      },
    },
  });
  await coordA.enqueue({ operationId: operationId(), payload: makeDeltaPayload("TabEpoch1 ") });
  await coordA.enqueue({ operationId: operationId(), payload: makeDeltaPayload("TabEpoch2 ") });
  const flushing = coordA.flush();
  await started.promise;
  tabB.broadcastInvalidation("epoch_changed");
  assert.equal(coordA.state.halted, true);
  assert.equal(coordA.state.writable, false);
  release.resolve();
  const outcome = await flushing;
  assert.equal(outcome.skippedReason, "halted");
  assert.deepEqual(sent, [1]);
  coordA.close();
  tabA.close();
  tabB.close();

  // Mutation control: serialized handleEpochChanged reproduces both old-epoch sends and fails.
  const mutated = await probeEpochDuringStalledFlush(SerializedEpochOutboxCoordinator);
  assert.equal(mutated.epochResolvedBeforeSendRelease, false);
  assert.throws(() => assert.deepEqual(mutated.sentSeqs, [1]), assert.AssertionError);
  assert.deepEqual(mutated.sentSeqs, [1, 2]);
});

async function probeRejectedTransportSend(CoordinatorCtor, count) {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const sentSeqs = [];
  let failFirst = true;

  const coord = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    now: () => 6000,
    transport: {
      async sendOperation(op) {
        sentSeqs.push(op.clientSeq);
        if (failFirst) {
          failFirst = false;
          throw new Error("socket reset mid-send");
        }
        return {
          kind: "acked",
          receipt: { operationId: op.operationId, serverSeq: op.clientSeq, canonicalRevision: op.clientSeq + 1 },
        };
      },
    },
  });

  for (let i = 0; i < count; i++) {
    await coord.enqueue({ operationId: operationId(), payload: makeDeltaPayload(`Op${i + 1} `) });
  }

  let firstThrew = false;
  let firstFlush = null;
  try {
    firstFlush = await coord.flush();
  } catch {
    firstThrew = true;
  }
  const persistedAfterFailure = structuredClone([...backing.records.values()][0]);
  const secondFlush = await coord.flush();
  return { firstThrew, firstFlush, persistedAfterFailure, secondFlush, sentSeqs };
}

test("rejected transport promise recovers head out of in_flight and preserves strict per-note FIFO (P2-2)", async () => {
  // Two operations: first send rejects -> head returns durably to pending -> second flush sends [1, 2] in order.
  const twoOps = await probeRejectedTransportSend(OfflineOutboxCoordinator, 2);
  assert.equal(twoOps.firstThrew, false);
  assert.equal(twoOps.firstFlush.flushedCount, 0);
  assert.equal(twoOps.firstFlush.state.state, "reconnecting");
  assert.equal(twoOps.persistedAfterFailure.entries[0].status, "pending");
  assert.equal(twoOps.persistedAfterFailure.entries[0].attempts, 1);
  assert.equal(twoOps.secondFlush.flushedCount, 2);
  assert.equal(twoOps.secondFlush.state.state, "durable_committed");
  assert.deepEqual(twoOps.sentSeqs, [1, 1, 2]);

  // Single operation: first send rejects -> second flush retries and commits without requiring restore().
  const oneOp = await probeRejectedTransportSend(OfflineOutboxCoordinator, 1);
  assert.equal(oneOp.firstThrew, false);
  assert.equal(oneOp.persistedAfterFailure.entries[0].status, "pending");
  assert.equal(oneOp.secondFlush.flushedCount, 1);
  assert.equal(oneOp.secondFlush.state.state, "durable_committed");
  assert.deepEqual(oneOp.sentSeqs, [1, 1]);

  // Mutation control: uncaught transport rejection strands op 1 in_flight in storage and breaks recovery.
  const mutated = await probeRejectedTransportSend(UncaughtTransportOutboxCoordinator, 2);
  assert.equal(mutated.firstThrew, true);
  assert.equal(mutated.persistedAfterFailure.entries[0].status, "in_flight");
  assert.throws(() => assert.equal(mutated.secondFlush.flushedCount, 2), assert.AssertionError);
});

async function probeFailedRecoveryDismissal(CoordinatorCtor) {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const op1 = operationId();
  const op2 = operationId();
  const payload1 = makeDeltaPayload("RetainedOp1 ");
  const payload2 = makeDeltaPayload("QueuedOp2 ");
  const sent = [];

  const coord = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    now: () => 7000,
    transport: {
      async sendOperation(op) {
        sent.push(op.operationId);
        if (op.operationId === op1) {
          return {
            kind: "rejected",
            code: "conflict_requires_recovery",
            reason: "Canonical conflict",
            canonicalRevision: 5,
          };
        }
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 6, canonicalRevision: 7 } };
      },
    },
  });

  await coord.enqueue({ operationId: op1, payload: payload1 });
  await coord.enqueue({ operationId: op2, payload: payload2 });
  await coord.flush();
  assert.deepEqual(sent, [op1]);

  // Inject persistence failure during dismissal of op1.
  backing.failNextSaveError = new Error("quota error on dismiss");
  let dismissFailed = false;
  try {
    await coord.acknowledgeRejectedOperation(op1, async () => true);
  } catch {
    dismissFailed = true;
  }

  const exportedAfterFailedDismiss = await coord.exportRejectedOperations(async () => true);
  const flushAfterFailedDismiss = await coord.flush();
  const persistedAfterFlush = structuredClone([...backing.records.values()][0]);

  return {
    op1,
    op2,
    payload1,
    dismissFailed,
    exportedAfterFailedDismiss,
    flushAfterFailedDismiss,
    persistedAfterFlush,
    sent,
    coord,
  };
}

test("failed recovery-dismissal persistence retains rejected bytes and blocks later flush bypass (P2-3)", async () => {
  const result = await probeFailedRecoveryDismissal(OfflineOutboxCoordinator);
  assert.equal(result.dismissFailed, true);
  assert.equal(result.exportedAfterFailedDismiss.length, 1);
  assert.equal(result.exportedAfterFailedDismiss[0].operation.operationId, result.op1);
  assert.equal(result.exportedAfterFailedDismiss[0].operation.payload, result.payload1);
  assert.equal(result.flushAfterFailedDismiss.flushedCount, 0);
  assert.equal(result.flushAfterFailedDismiss.skippedReason, "rejected_pending");
  assert.deepEqual(result.sent, [result.op1], "op 2 must not be sent while op 1 dismissal failed");
  assert.equal(result.persistedAfterFlush.entries.length, 2);
  assert.equal(result.persistedAfterFlush.entries[0].operation.operationId, result.op1);
  assert.equal(result.persistedAfterFlush.entries[0].status, "rejected");

  // Once storage recovers, retrying dismissal succeeds durably and unblocks op 2.
  const afterRetry = await result.coord.acknowledgeRejectedOperation(result.op1, async () => true);
  assert.equal(afterRetry.rejectedOperations.length, 0);
  const finalFlush = await result.coord.flush();
  assert.equal(finalFlush.flushedCount, 1);
  assert.deepEqual(result.sent, [result.op1, result.op2]);

  // Mutation control: premature in-memory removal loses retained bytes and lets op 2 overwrite storage.
  const mutated = await probeFailedRecoveryDismissal(PrematureDismissOutboxCoordinator);
  assert.equal(mutated.dismissFailed, true);
  assert.throws(() => assert.equal(mutated.exportedAfterFailedDismiss.length, 1), assert.AssertionError);
  assert.throws(() => assert.deepEqual(mutated.sent, [mutated.op1]), assert.AssertionError);
  assert.equal(mutated.persistedAfterFlush.entries.length, 0);
});

async function probeLeaseExpiryDuringInFlightSave(CoordinatorCtor) {
  const scope = outboxScope();
  const replicaId = operationId();
  const hub = createInMemoryTabHub();
  let clock = 20_000;
  const timers = new Map();
  let timerId = 1;
  const scheduleTimeout = (cb, ms) => {
    const id = timerId++;
    timers.set(id, { cb, at: clock + ms });
    return id;
  };
  const clearScheduledTimeout = (id) => {
    timers.delete(id);
  };
  const tabA = hub.createCoordinator({ tabId: "save-lease-a", now: () => clock, scheduleTimeout, clearScheduledTimeout });
  const tabB = hub.createCoordinator({ tabId: "save-lease-b", now: () => clock, scheduleTimeout, clearScheduledTimeout });
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true, multiTabLeaseEnabled: true });
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };

  // Slow storage wrapper that advances fake clock past the 50ms lease TTL during the `in_flight` save.
  const baseStorage = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  let saveCount = 0;
  let peerTookOver = false;
  const slowStorage = {
    load: () => baseStorage.load(),
    purgeAccount: () => baseStorage.purgeAccount(),
    purgeReplica: () => baseStorage.purgeReplica(),
    async save(record) {
      saveCount++;
      await baseStorage.save(record);
      if (saveCount === 2) {
        // Advance clock past the 50ms lease TTL during the in_flight save and expire timers.
        clock += 100;
        for (const [id, entry] of [...timers]) {
          if (entry.at <= clock) {
            timers.delete(id);
            entry.cb();
          }
        }
        await tick();
        const peerLease = await tabB.tryAcquireFlushLease(
          `graphstead:outbox:${scope.workspace}:${scope.note}:${scope.epoch}`,
          500,
        );
        if (peerLease.acquired) {
          peerTookOver = true;
          await peerLease.lease.release();
        }
      }
    },
  };

  let transportCalls = 0;
  const coord = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: slowStorage,
    tabs: tabA,
    guard,
    now: () => clock,
    flushLeaseTtlMs: 50,
    transport: {
      async sendOperation(op) {
        transportCalls++;
        return { kind: "acked", receipt: { operationId: op.operationId, serverSeq: 1, canonicalRevision: 2 } };
      },
    },
  });

  await coord.enqueue({ operationId: operationId(), payload: makeDeltaPayload("SlowSave ") });
  const flushResult = await coord.flush();
  const pendingAfterExpired = coord.pendingOperations;
  coord.close();
  tabA.close();
  tabB.close();
  return { flushResult, transportCalls, peerTookOver, pendingAfterExpired };
}

test("lease expiry during in_flight save prevents stale transport send and preserves pending operation (P2-4)", async () => {
  const result = await probeLeaseExpiryDuringInFlightSave(OfflineOutboxCoordinator);
  assert.equal(result.peerTookOver, true);
  assert.equal(result.flushResult.skippedReason, "lease_expired");
  assert.equal(result.flushResult.flushedCount, 0);
  assert.equal(result.transportCalls, 0, "expired lease holder must never invoke sendOperation");
  assert.equal(result.pendingAfterExpired.length, 1);

  // Mutation control: skipping the post-save lease check transmits one stale send before observing expiry.
  const mutated = await probeLeaseExpiryDuringInFlightSave(UncheckedPostSaveLeaseCoordinator);
  assert.equal(mutated.peerTookOver, true);
  assert.throws(() => assert.equal(mutated.transportCalls, 0), assert.AssertionError);
  assert.equal(mutated.transportCalls, 1);
});

// === PR #65 Round 2 P2 regression and mutation-control tests ===

async function probeEpochDuringFreshRestore(CoordinatorCtor) {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const op1 = operationId();
  const op2 = operationId();
  const payload1 = makeDeltaPayload("DurableOp1 ");
  const payload2 = makeDeltaPayload("DurableOp2 ");

  // Seed two durable operations into storage via an initial coordinator.
  const seeder = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    now: () => 1000,
    transport: { sendOperation: async () => ({ kind: "retryable_error", offline: true, reason: "offline" }) },
  });
  await seeder.enqueue({ operationId: op1, payload: payload1 });
  await seeder.enqueue({ operationId: op2, payload: payload2 });

  // Wrap storage so the fresh coordinator's load() pauses AFTER reading the two ops.
  const baseStorage = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  const loadRead = deferred();
  const releaseLoad = deferred();
  let pausedOnce = false;
  const heldLoadStorage = {
    async load() {
      const record = await baseStorage.load();
      if (!pausedOnce) {
        pausedOnce = true;
        loadRead.resolve();
        await releaseLoad.promise;
      }
      return record;
    },
    save: (record) => baseStorage.save(record),
    purgeAccount: () => baseStorage.purgeAccount(),
    purgeReplica: () => baseStorage.purgeReplica(),
  };

  const fresh = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: heldLoadStorage,
    guard,
    now: () => 2000,
    transport: { sendOperation: async () => { throw new Error("must not send"); } },
  });

  const restoring = fresh.restore();
  await loadRead.promise;

  // Epoch invalidation arrives while restore()'s load is still pending.
  const epochPromise = fresh.handleEpochChanged("Epoch rotated during restore", 20);
  const immediateState = fresh.state;

  releaseLoad.resolve();
  await restoring;
  await epochPromise;

  const exported = await fresh.exportRejectedOperations(async () => true);
  const persisted = structuredClone([...backing.records.values()][0]);
  return { op1, op2, payload1, payload2, immediateState, finalState: fresh.state, exported, persisted };
}

test("epoch invalidation during fresh restore preserves durable operations and authorized recovery export (Round 2 P2-1)", async () => {
  const result = await probeEpochDuringFreshRestore(OfflineOutboxCoordinator);
  assert.equal(result.immediateState.halted, true);
  assert.equal(result.immediateState.writable, false);
  assert.equal(result.immediateState.canonicalRevision, 20);
  assert.equal(result.finalState.state, "failed");
  assert.equal(result.finalState.halted, true);
  assert.equal(result.finalState.canonicalRevision, 20);
  assert.equal(result.exported.length, 2);
  assert.deepEqual(
    result.exported.map((r) => [r.operation.operationId, r.operation.payload, r.code]),
    [
      [result.op1, result.payload1, "epoch_changed"],
      [result.op2, result.payload2, "epoch_changed"],
    ],
  );
  assert.equal(result.persisted.entries.length, 2);
  assert.equal(result.persisted.haltedReason, "epoch_changed");
  assert.equal(result.persisted.committedRevision, 20);
  assert.deepEqual(
    result.persisted.entries.map((e) => [e.operation.operationId, e.operation.payload, e.status]),
    [
      [result.op1, result.payload1, "rejected"],
      [result.op2, result.payload2, "rejected"],
    ],
  );

  // Also verify handleEpochChanged() on a fresh un-restored coordinator loads and preserves durable ops.
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const seededOp = operationId();
  const seededPayload = makeDeltaPayload("UnrestoredOp ");
  const seeder = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    transport: { sendOperation: async () => ({ kind: "retryable_error", offline: true, reason: "offline" }) },
  });
  await seeder.enqueue({ operationId: seededOp, payload: seededPayload });

  const unloaded = new OfflineOutboxCoordinator({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: new InMemoryOutboxStorage(scope, replicaId, auth, backing),
    guard,
    transport: { sendOperation: async () => { throw new Error("must not send"); } },
  });
  await unloaded.handleEpochChanged("Epoch rotated before restore", 25);
  const exportedUnloaded = await unloaded.exportRejectedOperations(async () => true);
  assert.equal(exportedUnloaded.length, 1);
  assert.equal(exportedUnloaded[0].operation.operationId, seededOp);
  assert.equal(exportedUnloaded[0].operation.payload, seededPayload);
  const persistedUnloaded = [...backing.records.values()][0];
  assert.equal(persistedUnloaded.entries.length, 1);
  assert.equal(persistedUnloaded.committedRevision, 25);

  // Mutation control: overwriting unloaded storage and discarding restore loses both durable ops.
  const mutated = await probeEpochDuringFreshRestore(DiscardRestoreOnEpochCoordinator);
  assert.throws(() => assert.equal(mutated.exported.length, 2), assert.AssertionError);
  assert.equal(mutated.exported.length, 0);
  assert.equal(mutated.persisted.entries.length, 0);
});

async function probeEpochDuringStalledCanonicalSave(CoordinatorCtor) {
  const scope = outboxScope();
  const replicaId = operationId();
  const backing = new InMemoryOutboxStore();
  const auth = { check: async () => true, consented: () => true };
  const guard = createCollaborationFeatureGuard({ offlineOutboxEnabled: true });
  const baseStorage = new InMemoryOutboxStorage(scope, replicaId, auth, backing);
  const op1 = operationId();
  const payload1 = makeDeltaPayload("PendingBeforeCanonical ");

  const canonicalSaveEntered = deferred();
  const releaseCanonicalSave = deferred();
  let pauseNextCanonicalSave = false;
  const wrappedStorage = {
    load: () => baseStorage.load(),
    purgeAccount: () => baseStorage.purgeAccount(),
    purgeReplica: () => baseStorage.purgeReplica(),
    async save(record) {
      if (pauseNextCanonicalSave && record.committedRevision === 2) {
        pauseNextCanonicalSave = false;
        canonicalSaveEntered.resolve();
        await releaseCanonicalSave.promise;
      }
      await baseStorage.save(record);
    },
  };

  const coord = new CoordinatorCtor({
    scope,
    replicaId,
    role: "editor",
    writable: true,
    consented: () => true,
    storage: wrappedStorage,
    guard,
    now: () => 8000,
    transport: { sendOperation: async () => ({ kind: "retryable_error", offline: true, reason: "offline" }) },
  });

  await coord.enqueue({ operationId: op1, payload: payload1 });

  // Pause applyCanonicalSnapshot(..., 1, 2) inside storage.save().
  pauseNextCanonicalSave = true;
  const canonPromise = coord.applyCanonicalSnapshot(encodeBytes(seed("Rev 2 snapshot")), 1, 2);
  await canonicalSaveEntered.promise;

  // Epoch invalidation advances canonical revision to 20 while rev-2 save is stalled.
  const epochPromise = coord.handleEpochChanged("Epoch rotated to rev 20", 20);
  releaseCanonicalSave.resolve();

  const canonApplied = await canonPromise;
  await epochPromise;

  // Acknowledge the retained rejected op; must persist revision 20 (never regress to 2).
  await coord.acknowledgeRejectedOperation(op1, async () => true);
  const persistedAfterDismiss = structuredClone([...backing.records.values()][0]);
  return {
    canonApplied,
    reducerRevision: coord.state.canonicalRevision,
    persistedRevision: persistedAfterDismiss.committedRevision,
    persistedEntries: persistedAfterDismiss.entries,
  };
}

test("epoch invalidation during stalled canonical save preserves revision 20 across recovery dismissal (Round 2 P2-2)", async () => {
  const result = await probeEpochDuringStalledCanonicalSave(OfflineOutboxCoordinator);
  assert.equal(result.canonApplied, false);
  assert.equal(result.reducerRevision, 20);
  assert.equal(result.persistedRevision, 20);
  assert.equal(result.persistedEntries.length, 0);

  // Mutation control: unguarded post-save canonical commit regresses persisted revision to 2 while reducer reports 20.
  const mutated = await probeEpochDuringStalledCanonicalSave(StaleCanonicalCommitCoordinator);
  assert.equal(mutated.reducerRevision, 20);
  assert.throws(() => assert.equal(mutated.persistedRevision, 20), assert.AssertionError);
  assert.equal(mutated.persistedRevision, 2);
});

// === Stage 2 #46 awareness client, socket, overlay contract and feature guard ===

const AWARENESS_WORKSPACE = "00000000-0000-4000-8000-0000000000aa";
const AWARENESS_NOTE = "00000000-0000-4000-8000-0000000000bb";
const AWARENESS_EPOCH = "00000000-0000-4000-8000-0000000000cc";
const awarenessHandle = (value) => `ah_${String(value).padStart(32, "0")}`;

function awarenessParticipant(handle, overrides = {}) {
  return {
    handle,
    color: "teal",
    selection: null,
    ttl_remaining_ms: 30000,
    ...overrides,
  };
}

function awarenessSelection(index = 1) {
  return {
    root: "body",
    anchor: { kind: "item", client: 1, clock: index, assoc: -1 },
    head: { kind: "item", client: 1, clock: index + 1, assoc: 0 },
  };
}

function awarenessSnapshot({ epoch = AWARENESS_EPOCH, seq = 0, participants = [] } = {}) {
  return { type: "awareness_snapshot", version: 1, epoch, seq, participants };
}

function createAwarenessClock() {
  let current = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(handler, timeoutMs) {
      const id = nextId++;
      timers.set(id, { handler, at: current + Math.max(0, timeoutMs) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setNow(value) {
      current = value;
    },
    advance(ms) {
      const target = current + Math.max(0, ms);
      for (;;) {
        let nextIdFound = null;
        let next = null;
        for (const [id, entry] of timers) {
          if (entry.at > target) continue;
          if (!next || entry.at < next.at || (entry.at === next.at && id < nextIdFound)) {
            next = entry;
            nextIdFound = id;
          }
        }
        if (!next) break;
        timers.delete(nextIdFound);
        if (next.at > current) current = next.at;
        next.handler();
      }
      if (target > current) current = target;
    },
    pendingDelays() {
      return [...timers.values()]
        .map((entry) => entry.at - current)
        .sort((left, right) => left - right);
    },
  };
}

function createAwarenessHarness(configuration = {}) {
  const clock = createAwarenessClock();
  const sockets = [];
  let refreshCalls = 0;
  let refreshResult = configuration.refreshSettings ?? (async () => true);
  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    frames = [];
    closed = false;
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    send(text) {
      this.frames.push(JSON.parse(text));
    }
    close(code) {
      this.closed = true;
      this.readyState = 3;
      this.lastCloseCode = code ?? null;
    }
    serverClose(code = 1006) {
      this.closed = true;
      this.readyState = 3;
      this.onclose?.({ code });
    }
    message(frame) {
      const data = typeof frame === "string" ? frame : JSON.stringify(frame);
      this.onmessage?.({ data });
    }
  }
  const previousWindow = globalThis.window;
  globalThis.window = {
    location: { origin: configuration.origin ?? "https://notes.example.invalid" },
  };
  return {
    clock,
    sockets,
    refreshCalls: () => refreshCalls,
    setRefreshResult(next) {
      refreshResult = next;
    },
    connect(overrides = {}) {
      const statuses = [];
      const participants = [];
      const errors = [];
      const controller = connectAwareness({
        workspace: AWARENESS_WORKSPACE,
        note: AWARENESS_NOTE,
        displayName: configuration.displayName,
        allowInsecureLoopback: configuration.allowInsecureLoopback ?? false,
        webSocket: FakeSocket,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        refreshSettings: async () => {
          refreshCalls++;
          return refreshResult();
        },
        onStatus: (status) => statuses.push(status),
        onParticipants: (list) => participants.push(list.map((item) => item.handle)),
        onError: (code) => errors.push(code),
        ...overrides,
      });
      return { controller, statuses, participants, errors };
    },
    restore() {
      globalThis.window = previousWindow;
    },
  };
}

test("awareness socket uses current-host WSS, exact subprotocol, and loopback-only insecure test origin", () => {
  assert.equal(
    validateAwarenessInboundFrame({ ...awarenessSnapshot(), extra: true }),
    null,
  );
  assert.equal(
    validateAwarenessInboundFrame({
      type: "awareness_snapshot",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 0,
      participants: [{ ...awarenessParticipant(awarenessHandle(1)), extra: true }],
    }),
    null,
  );
  assert.equal(validateAwarenessInboundFrame({ type: "error", code: "invalid_message" })?.code, "invalid_message");
  assert.equal(validateAwarenessInboundFrame({ type: "error", code: "unknown" }), null);
  assert.equal(
    validateAwarenessInboundFrame({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 0,
      action: "upsert",
      participant: awarenessParticipant("ah_invalid"),
    }),
    null,
  );
  assert.equal(
    buildAwarenessSocketUrl({
      origin: "https://notes.example.invalid",
      workspace: AWARENESS_WORKSPACE,
      note: AWARENESS_NOTE,
    }),
    `wss://notes.example.invalid/api/notes/${AWARENESS_NOTE}/awareness/ws?workspace=${AWARENESS_WORKSPACE}`,
  );
  assert.throws(
    () =>
      buildAwarenessSocketUrl({
        origin: "http://notes.example.invalid",
        workspace: AWARENESS_WORKSPACE,
        note: AWARENESS_NOTE,
      }),
    /WSS/,
  );
  assert.throws(
    () =>
      buildAwarenessSocketUrl({
        origin: "http://localhost:5173",
        workspace: AWARENESS_WORKSPACE,
        note: AWARENESS_NOTE,
      }),
    /WSS/,
  );
  assert.equal(
    buildAwarenessSocketUrl({
      origin: "http://localhost:5173",
      workspace: AWARENESS_WORKSPACE,
      note: AWARENESS_NOTE,
      allowInsecureLoopback: true,
    }),
    `ws://localhost:5173/api/notes/${AWARENESS_NOTE}/awareness/ws?workspace=${AWARENESS_WORKSPACE}`,
  );
  assert.equal(
    buildAwarenessSocketUrl({
      origin: "http://[::1]:3000",
      workspace: AWARENESS_WORKSPACE,
      note: AWARENESS_NOTE,
      allowInsecureLoopback: true,
    }).startsWith("ws://[::1]:3000/api/notes/"),
    true,
  );
  assert.throws(
    () =>
      buildAwarenessSocketUrl({
        origin: "http://notes.example.invalid",
        workspace: AWARENESS_WORKSPACE,
        note: AWARENESS_NOTE,
        allowInsecureLoopback: true,
      }),
    /WSS/,
  );
  assert.throws(
    () =>
      buildAwarenessSocketUrl({
        origin: "https://notes.example.invalid",
        workspace: AWARENESS_WORKSPACE.toUpperCase(),
        note: AWARENESS_NOTE,
      }),
    /workspace/,
  );
  assert.throws(
    () =>
      buildAwarenessSocketUrl({
        origin: "https://notes.example.invalid",
        workspace: AWARENESS_WORKSPACE,
        note: "not-a-uuid",
      }),
    /note/,
  );

  const harness = createAwarenessHarness();
  try {
    const connection = harness.connect();
    assert.equal(harness.sockets.length, 1);
    assert.equal(
      harness.sockets[0].url,
      `wss://notes.example.invalid/api/notes/${AWARENESS_NOTE}/awareness/ws?workspace=${AWARENESS_WORKSPACE}`,
    );
    assert.equal(harness.sockets[0].protocol, "graphstead-awareness-v1");
    assert.deepEqual(connection.statuses, ["connecting"]);
    assert.deepEqual(connection.participants, []);
    assert.equal(connection.controller.status, "connecting");
    connection.controller.invalidate();
  } finally {
    harness.restore();
  }
});

test("awareness client modules contain no persistence, logging or analytics sinks", () => {
  for (const file of [
    "frontend/contracts/awareness.ts",
    "frontend/adapters/web/awareness-socket.ts",
    "frontend/presentation/use-awareness.ts",
    "frontend/presentation/awareness-overlay.tsx",
  ]) {
    const source = readFileSync(resolve(root, file), "utf8");
    assert.equal(
      /(?:localStorage|sessionStorage|indexedDB|console\s*\.|sendBeacon|OutboxCoordinator|IndexedDbOutbox|analytics\s*[.(])/.test(
        source,
      ),
      false,
      file,
    );
  }
});

test("awareness socket waits for snapshot, replaces opaque handles, applies upsert/remove, resnapshots gaps and discards stale sockets", async () => {
  const harness = createAwarenessHarness();
  try {
    const first = harness.connect();
    const socket0 = harness.sockets[0];
    socket0.open();
    assert.equal(first.controller.status, "connecting");
    // Events before the first snapshot fail closed and never populate state.
    socket0.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 1,
      action: "remove",
      handle: awarenessHandle(1),
    });
    assert.equal(first.controller.status, "disabled");
    assert.deepEqual(first.participants.at(-1), []);
    assert.equal(socket0.closed, true);
    assert.ok(first.errors.includes("protocol_error"));
    assert.deepEqual(harness.clock.pendingDelays(), []);

    const second = harness.connect();
    const socket1 = harness.sockets.at(-1);
    socket1.open();
    socket1.message(
      awarenessSnapshot({
        seq: 5,
        participants: [
          awarenessParticipant(awarenessHandle(1), { color: "coral", display_name: "Alice" }),
          awarenessParticipant(awarenessHandle(2), { color: "teal" }),
        ],
      }),
    );
    assert.equal(second.controller.status, "live");
    assert.equal(second.controller.epoch, AWARENESS_EPOCH);
    assert.equal(second.controller.seq, 5);
    assert.deepEqual(
      second.controller.participants.map((participant) => participant.handle).sort(),
      [awarenessHandle(1), awarenessHandle(2)],
    );
    const activeFrames = socket1.frames.filter((frame) => frame.type === "awareness");
    assert.equal(activeFrames.length, 1);
    assert.equal(activeFrames[0].state, "active");
    assert.equal(activeFrames[0].version, 1);
    assert.equal(activeFrames[0].epoch, AWARENESS_EPOCH);
    assert.equal("display_name" in activeFrames[0], false);

    socket1.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 6,
      action: "upsert",
      participant: awarenessParticipant(awarenessHandle(3), {
        color: "plum",
        display_name: "Bob",
      }),
    });
    assert.deepEqual(
      second.controller.participants.map((participant) => participant.handle).sort(),
      [awarenessHandle(1), awarenessHandle(2), awarenessHandle(3)],
    );
    socket1.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 7,
      action: "remove",
      handle: awarenessHandle(1),
    });
    assert.deepEqual(
      second.controller.participants.map((participant) => participant.handle).sort(),
      [awarenessHandle(2), awarenessHandle(3)],
    );

    // A sequence gap triggers an immediate resnapshot on a fresh socket after settings refresh.
    const refreshBefore = harness.refreshCalls();
    socket1.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 9,
      action: "remove",
      handle: awarenessHandle(2),
    });
    assert.equal(second.controller.status, "connecting");
    assert.deepEqual(second.participants.at(-1), []);
    assert.equal(socket1.closed, true);
    await tick();
    assert.equal(harness.refreshCalls(), refreshBefore + 1);
    assert.equal(harness.sockets.length, 3);
    const socket2 = harness.sockets.at(-1);
    assert.notEqual(socket2, socket1);
    assert.equal(
      socket2.url,
      `wss://notes.example.invalid/api/notes/${AWARENESS_NOTE}/awareness/ws?workspace=${AWARENESS_WORKSPACE}`,
    );
    assert.equal(socket2.protocol, "graphstead-awareness-v1");
    // Stale old socket frames are discarded.
    socket1.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 8,
      action: "upsert",
      participant: awarenessParticipant(awarenessHandle(9)),
    });
    assert.deepEqual(second.controller.participants, []);
    socket2.open();
    socket2.message(
      awarenessSnapshot({
        seq: 9,
        participants: [awarenessParticipant(awarenessHandle(3), { color: "plum" })],
      }),
    );
    assert.equal(second.controller.status, "live");
    assert.equal(second.controller.seq, 9);
    assert.deepEqual(
      second.controller.participants.map((participant) => participant.handle),
      [awarenessHandle(3)],
    );

    // Epoch change wipes immediately, stops and never reconnects.
    socket2.message({
      type: "awareness_event",
      version: 1,
      epoch: "00000000-0000-4000-8000-0000000000dd",
      seq: 10,
      action: "remove",
      handle: awarenessHandle(3),
    });
    assert.deepEqual(second.participants.at(-1), []);
    assert.equal(second.controller.participants.length, 0);
    assert.equal(second.controller.status, "disabled");
    assert.equal(socket2.closed, true);
    assert.ok(second.errors.includes("epoch_changed"));
    assert.deepEqual(harness.clock.pendingDelays(), []);
    const socketCountAfterEpoch = harness.sockets.length;
    socket1.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 10,
      action: "upsert",
      participant: awarenessParticipant(awarenessHandle(10)),
    });
    assert.equal(harness.sockets.length, socketCountAfterEpoch);
    assert.equal(second.controller.participants.length, 0);
  } finally {
    harness.restore();
  }
});

test("awareness client rate-limits sends to 4/s including 10s heartbeat, validates chosen display names and sends clear on leave", () => {
  assert.equal(validateAwarenessDisplayName("  Alice  "), "Alice");
  assert.equal(validateAwarenessDisplayName("alice@example.invalid"), null);
  assert.equal(validateAwarenessDisplayName("bad\u0007name"), null);
  assert.equal(validateAwarenessDisplayName(""), null);
  assert.equal(validateAwarenessDisplayName("x".repeat(65)), null);
  assert.equal(validateAwarenessSelection(awarenessSelection(1))?.root, "body");
  assert.equal(
    validateAwarenessSelection({
      ...awarenessSelection(1),
      anchor: { kind: "item", client: 1.5, clock: 1, assoc: 0 },
    }),
    null,
  );
  assert.equal(validateAwarenessSelection({ ...awarenessSelection(1), root: "meta" }), null);

  const harness = createAwarenessHarness({ displayName: "  Alice  " });
  try {
    const connection = harness.connect();
    const socket = harness.sockets[0];
    socket.open();
    socket.message(awarenessSnapshot({ seq: 0, participants: [] }));
    assert.equal(connection.controller.status, "live");
    assert.equal(socket.frames.length, 1);
    assert.equal(socket.frames[0].display_name, "Alice");
    assert.equal("selection" in socket.frames[0], false);

    for (let index = 1; index <= 10; index++)
      connection.controller.setSelection(awarenessSelection(index));
    let active = socket.frames.filter(
      (frame) => frame.type === "awareness" && frame.state === "active",
    );
    assert.equal(active.length, 4);
    assert.equal(active.at(-1).selection.head.clock, 4);
    harness.clock.advance(1000);
    active = socket.frames.filter(
      (frame) => frame.type === "awareness" && frame.state === "active",
    );
    assert.equal(active.length, 5);
    assert.equal(active.at(-1).selection.head.clock, 11);
    for (let index = 11; index <= 15; index++)
      connection.controller.setSelection(awarenessSelection(index));
    active = socket.frames.filter(
      (frame) => frame.type === "awareness" && frame.state === "active",
    );
    assert.equal(active.length, 8);
    harness.clock.advance(1000);
    active = socket.frames.filter(
      (frame) => frame.type === "awareness" && frame.state === "active",
    );
    assert.equal(active.length, 9);
    assert.equal(active.at(-1).selection.head.clock, 16);
    assert.equal(active.every((frame) => frame.version === 1), true);
    assert.equal(active.every((frame) => frame.epoch === AWARENESS_EPOCH), true);

    // Idle heartbeat sends an active frame every 10 seconds.
    connection.controller.invalidate();
    harness.clock.setNow(0);
    const idle = harness.connect();
    const idleSocket = harness.sockets.at(-1);
    idleSocket.open();
    idleSocket.message(awarenessSnapshot({ seq: 0, participants: [] }));
    assert.equal(idleSocket.frames.length, 1);
    harness.clock.advance(9999);
    assert.equal(idleSocket.frames.length, 1);
    harness.clock.advance(1);
    assert.equal(idleSocket.frames.length, 2);
    assert.equal(idleSocket.frames.at(-1).type, "awareness");
    assert.equal(idleSocket.frames.at(-1).state, "active");
    harness.clock.advance(10000);
    assert.equal(idleSocket.frames.length, 3);
    idle.controller.invalidate();

    // Heartbeat shares the same <=4/s rate limiter as selection updates.
    harness.clock.setNow(0);
    const busy = harness.connect();
    const busySocket = harness.sockets.at(-1);
    busySocket.open();
    busySocket.message(awarenessSnapshot({ seq: 0, participants: [] }));
    harness.clock.advance(9999);
    for (let index = 1; index <= 4; index++)
      busy.controller.setSelection(awarenessSelection(index));
    assert.equal(busySocket.frames.length, 5, "initial active + four updates");
    harness.clock.advance(1);
    assert.equal(busySocket.frames.length, 5, "heartbeat waits for a rate slot");
    harness.clock.advance(999);
    assert.equal(busySocket.frames.length, 6);
    assert.equal(busySocket.frames.at(-1).state, "active");
    busy.controller.invalidate();

    // Invalid chosen display name is omitted; leave sends clear without optional fields.
    harness.clock.setNow(0);
    const leaving = harness.connect({ displayName: "alice@example.invalid" });
    const leaveSocket = harness.sockets.at(-1);
    leaveSocket.open();
    leaveSocket.message(
      awarenessSnapshot({
        seq: 0,
        participants: [awarenessParticipant(awarenessHandle(7), { display_name: "Carol" })],
      }),
    );
    assert.equal("display_name" in leaveSocket.frames[0], false);
    assert.equal(leaving.controller.participants.length, 1);
    leaving.controller.leave();
    assert.deepEqual(leaving.participants.at(-1), []);
    assert.equal(leaving.controller.status, "disabled");
    assert.equal(leaveSocket.closed, true);
    assert.deepEqual(leaveSocket.frames.at(-1), {
      type: "awareness",
      version: 1,
      epoch: AWARENESS_EPOCH,
      state: "clear",
    });
    assert.deepEqual(Object.keys(leaveSocket.frames.at(-1)).sort(), [
      "epoch",
      "state",
      "type",
      "version",
    ]);
    assert.deepEqual(harness.clock.pendingDelays(), []);
  } finally {
    harness.restore();
  }
});

test("awareness leave requires this-socket snapshot and shares the rolling send budget without delaying teardown", async () => {
  const harness = createAwarenessHarness();
  try {
    // Snapshot + 3 active updates already fill the 4/s budget: leave suppresses clear and tears down now.
    const full = harness.connect();
    const fullSocket = harness.sockets.at(-1);
    fullSocket.open();
    fullSocket.message(
      awarenessSnapshot({
        seq: 0,
        participants: [awarenessParticipant(awarenessHandle(1))],
      }),
    );
    assert.equal(fullSocket.frames.length, 1);
    for (let index = 1; index <= 3; index++)
      full.controller.setSelection(awarenessSelection(index));
    assert.equal(fullSocket.frames.length, 4);
    full.controller.leave();
    assert.equal(fullSocket.frames.length, 4, "clear must not exceed 4 frames in one rolling second");
    assert.equal(
      fullSocket.frames.some((frame) => frame.state === "clear"),
      false,
    );
    assert.deepEqual(full.participants.at(-1), []);
    assert.equal(full.controller.status, "disabled");
    assert.equal(fullSocket.closed, true);
    assert.deepEqual(harness.clock.pendingDelays(), []);

    // Rolling budget survives a fast socket replacement; replacement active waits for a slot.
    harness.clock.setNow(0);
    const budget = harness.connect();
    const socketA = harness.sockets.at(-1);
    socketA.open();
    socketA.message(awarenessSnapshot({ seq: 0, participants: [] }));
    for (let index = 1; index <= 3; index++)
      budget.controller.setSelection(awarenessSelection(index));
    assert.equal(socketA.frames.length, 4);
    socketA.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 2,
      action: "remove",
      handle: awarenessHandle(1),
    });
    await tick();
    const socketB = harness.sockets.at(-1);
    assert.notEqual(socketB, socketA);
    socketB.open();
    socketB.message(awarenessSnapshot({ seq: 2, participants: [] }));
    assert.equal(socketB.frames.length, 0);
    assert.equal(harness.clock.pendingDelays().includes(1000), true);
    harness.clock.advance(1000);
    assert.equal(socketB.frames.length, 1);
    assert.equal(socketB.frames[0].state, "active");
    budget.controller.invalidate();
    assert.deepEqual(harness.clock.pendingDelays(), []);

    // A replacement socket without its own snapshot never sends clear with the prior epoch.
    harness.clock.setNow(0);
    const replacement = harness.connect();
    const firstSocket = harness.sockets.at(-1);
    firstSocket.open();
    firstSocket.message(awarenessSnapshot({ seq: 0, participants: [] }));
    firstSocket.serverClose(1006);
    harness.clock.advance(500);
    await tick();
    const replacementSocket = harness.sockets.at(-1);
    assert.notEqual(replacementSocket, firstSocket);
    assert.equal(replacement.controller.status, "connecting");
    replacementSocket.open();
    replacement.controller.leave();
    assert.equal(replacementSocket.frames.length, 0);
    assert.equal(replacementSocket.closed, true);
    assert.equal(replacement.controller.status, "disabled");
    assert.deepEqual(replacement.participants.at(-1), []);
    assert.deepEqual(harness.clock.pendingDelays(), []);
  } finally {
    harness.restore();
  }
});

test("awareness client expires participants monotonically with ttl_remaining_ms capped at 30s", () => {
  const harness = createAwarenessHarness();
  try {
    const connection = harness.connect();
    const socket = harness.sockets[0];
    socket.open();
    socket.message(
      awarenessSnapshot({
        seq: 0,
        participants: [
          awarenessParticipant(awarenessHandle(1), { ttl_remaining_ms: 45000 }),
        ],
      }),
    );
    assert.equal(connection.controller.participants.length, 1);
    harness.clock.advance(29999);
    assert.equal(connection.controller.participants.length, 1);
    harness.clock.advance(1);
    assert.equal(connection.controller.participants.length, 0);
    assert.deepEqual(connection.participants.at(-1), []);
    connection.controller.invalidate();
  } finally {
    harness.restore();
  }

  const monotonic = createAwarenessHarness();
  try {
    const connection = monotonic.connect();
    const socket = monotonic.sockets[0];
    socket.open();
    socket.message(
      awarenessSnapshot({
        seq: 0,
        participants: [awarenessParticipant(awarenessHandle(2), { ttl_remaining_ms: 30000 })],
      }),
    );
    assert.equal(connection.controller.participants.length, 1);
    monotonic.clock.setNow(20000);
    socket.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 1,
      action: "upsert",
      participant: awarenessParticipant(awarenessHandle(2), { ttl_remaining_ms: 1000 }),
    });
    monotonic.clock.setNow(5000);
    socket.message({
      type: "awareness_event",
      version: 1,
      epoch: AWARENESS_EPOCH,
      seq: 2,
      action: "upsert",
      participant: awarenessParticipant(awarenessHandle(2), { ttl_remaining_ms: 30000 }),
    });
    // Monotonic clock was observed at 20000, so the 30s expiry is at 50000.
    monotonic.clock.advance(44999);
    assert.equal(connection.controller.participants.length, 1);
    monotonic.clock.advance(1);
    assert.equal(connection.controller.participants.length, 0);
    assert.deepEqual(connection.participants.at(-1), []);
    connection.controller.invalidate();
  } finally {
    monotonic.restore();
  }
});

test("awareness client wipes immediately on opt-out, disconnect, revocation and errors, and reconnects only with capped backoff after settings refresh", async () => {
  const harness = createAwarenessHarness();
  try {
    const optOut = harness.connect();
    const optSocket = harness.sockets.at(-1);
    optSocket.open();
    optSocket.message(
      awarenessSnapshot({
        seq: 1,
        participants: [awarenessParticipant(awarenessHandle(1))],
      }),
    );
    assert.equal(optOut.controller.participants.length, 1);
    optOut.controller.invalidate();
    assert.deepEqual(optOut.participants.at(-1), []);
    assert.equal(optOut.controller.participants.length, 0);
    assert.equal(optOut.controller.status, "disabled");
    assert.equal(optSocket.closed, true);
    assert.deepEqual(harness.clock.pendingDelays(), []);
    // Stale socket frames and closes after invalidation are discarded.
    optSocket.message({ type: "error", code: "unauthorized" });
    optSocket.serverClose(1006);
    assert.equal(optOut.controller.status, "disabled");
    assert.deepEqual(harness.clock.pendingDelays(), []);

    const refreshBeforeRevocation = harness.refreshCalls();
    const revoked = harness.connect();
    const revokedSocket = harness.sockets.at(-1);
    revokedSocket.open();
    revokedSocket.message(
      awarenessSnapshot({
        seq: 1,
        participants: [awarenessParticipant(awarenessHandle(2))],
      }),
    );
    revokedSocket.serverClose(1008);
    assert.deepEqual(revoked.participants.at(-1), []);
    assert.equal(revoked.controller.status, "disabled");
    assert.deepEqual(harness.clock.pendingDelays(), []);
    assert.equal(harness.refreshCalls(), refreshBeforeRevocation);

    const missing = harness.connect();
    const missingSocket = harness.sockets.at(-1);
    missingSocket.open();
    missingSocket.serverClose(4403);
    assert.equal(missing.controller.status, "disabled");
    assert.deepEqual(harness.clock.pendingDelays(), []);
    assert.ok(missing.errors.includes("awareness_disabled"));

    const consent = harness.connect();
    const consentSocket = harness.sockets.at(-1);
    consentSocket.open();
    consentSocket.message(
      awarenessSnapshot({
        seq: 1,
        participants: [awarenessParticipant(awarenessHandle(3))],
      }),
    );
    consentSocket.message({ type: "error", code: "consent_required" });
    assert.deepEqual(consent.participants.at(-1), []);
    assert.equal(consent.controller.status, "disabled");
    assert.equal(consentSocket.closed, true);
    assert.ok(consent.errors.includes("consent_required"));

    // Transient disconnect wipes immediately and waits for settings refresh + backoff timer.
    const refreshBeforeTransient = harness.refreshCalls();
    const transient = harness.connect();
    const transientSocket = harness.sockets.at(-1);
    transientSocket.open();
    transientSocket.message(
      awarenessSnapshot({
        seq: 1,
        participants: [awarenessParticipant(awarenessHandle(4))],
      }),
    );
    assert.equal(transient.controller.status, "live");
    transientSocket.serverClose(1006);
    assert.deepEqual(transient.participants.at(-1), []);
    assert.equal(transient.controller.status, "disconnected");
    assert.equal(harness.refreshCalls(), refreshBeforeTransient);
    assert.deepEqual(harness.clock.pendingDelays(), [500]);
    harness.clock.advance(499);
    await tick();
    assert.equal(harness.refreshCalls(), refreshBeforeTransient);
    harness.clock.advance(1);
    await tick();
    assert.equal(harness.refreshCalls(), refreshBeforeTransient + 1);
    const firstReconnectSocket = harness.sockets.at(-1);
    assert.notEqual(firstReconnectSocket, transientSocket);
    assert.equal(firstReconnectSocket.url, transientSocket.url);
    assert.equal(transient.controller.status, "connecting");
    assert.deepEqual(harness.clock.pendingDelays(), []);

    // Repeated pre-snapshot failures back off with exponential cap at 30s.
    const delays = [];
    let currentSocket = firstReconnectSocket;
    for (let index = 0; index < 8; index++) {
      currentSocket.open();
      assert.deepEqual(harness.clock.pendingDelays(), []);
      currentSocket.serverClose(1006);
      const delay = harness.clock.pendingDelays()[0];
      delays.push(delay);
      harness.clock.advance(delay);
      await tick();
      currentSocket = harness.sockets.at(-1);
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    transient.controller.invalidate();
    assert.deepEqual(harness.clock.pendingDelays(), []);

    // A failed settings refresh on reconnect disables instead of reopening.
    harness.setRefreshResult(async () => false);
    const denied = harness.connect();
    const deniedSocket = harness.sockets.at(-1);
    deniedSocket.open();
    deniedSocket.message(
      awarenessSnapshot({
        seq: 1,
        participants: [awarenessParticipant(awarenessHandle(5))],
      }),
    );
    deniedSocket.serverClose(1006);
    assert.equal(denied.controller.status, "disconnected");
    assert.deepEqual(harness.clock.pendingDelays(), [500]);
    harness.clock.advance(500);
    await tick();
    assert.equal(denied.controller.status, "disabled");
    assert.equal(harness.sockets.at(-1), deniedSocket);
    assert.deepEqual(harness.clock.pendingDelays(), []);
  } finally {
    harness.restore();
  }
});

const FAKE_REACT_SOURCE = `
let active = null;
export function __setActive(value) { active = value; }
export function useState(initial) {
  const instance = active;
  const index = instance.cursor++;
  if (!(index in instance.slots)) {
    instance.slots[index] = typeof initial === "function" ? initial() : initial;
  }
  const setState = (updater) => {
    const previous = instance.slots[index];
    const next = typeof updater === "function" ? updater(previous) : updater;
    if (Object.is(previous, next)) return;
    instance.slots[index] = next;
    instance.rerender();
  };
  return [instance.slots[index], setState];
}
export function useRef(initial) {
  const instance = active;
  const index = instance.cursor++;
  if (!(index in instance.slots)) instance.slots[index] = { current: initial };
  return instance.slots[index];
}
export function useMemo(factory, deps) {
  const instance = active;
  const index = instance.cursor++;
  const previous = instance.slots[index];
  const changed = !previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
  if (changed) instance.slots[index] = { value: factory(), deps };
  return instance.slots[index].value;
}
export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}
export function useEffect(effect, deps) {
  const instance = active;
  const index = instance.cursor++;
  const previous = instance.slots[index];
  const changed = !previous || !deps || !previous.deps || deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
  if (changed) {
    instance.slots[index] = { deps };
    instance.pendingEffects.push({ index, effect });
  }
}
`;

function createHookRunner(TestReact, useAwareness, initialProps) {
  const instance = { cursor: 0, slots: [], pendingEffects: [], rerender: () => {} };
  const effectCleanups = new Map();
  let props = initialProps;
  let latest = null;
  let firstRender = null;
  let captureFirstRender = true;
  let rendering = false;
  let needsRender = true;
  let mounted = true;
  const tick = () => {
    if (!mounted) return;
    if (rendering) {
      needsRender = true;
      return;
    }
    rendering = true;
    try {
      while (needsRender) {
        needsRender = false;
        instance.cursor = 0;
        TestReact.__setActive(instance);
        latest = useAwareness(props);
        TestReact.__setActive(null);
        if (captureFirstRender) {
          firstRender = latest;
          captureFirstRender = false;
        }
        const pending = instance.pendingEffects.splice(0);
        for (const entry of pending) {
          const previousCleanup = effectCleanups.get(entry.index);
          if (previousCleanup) {
            effectCleanups.delete(entry.index);
            previousCleanup();
          }
          const cleanup = entry.effect();
          effectCleanups.set(entry.index, typeof cleanup === "function" ? cleanup : null);
        }
      }
    } finally {
      rendering = false;
      TestReact.__setActive(null);
    }
  };
  instance.rerender = () => {
    if (!mounted) return;
    needsRender = true;
    tick();
  };
  tick();
  return {
    get current() {
      return latest;
    },
    get firstRender() {
      return firstRender;
    },
    setProps(next) {
      props = next;
      firstRender = null;
      captureFirstRender = true;
      needsRender = true;
      tick();
    },
    unmount() {
      mounted = false;
      for (const cleanup of effectCleanups.values()) if (cleanup) cleanup();
      effectCleanups.clear();
    },
  };
}

test("awareness hook scopes state to current note and eligibility across delayed settings and delayed snapshots", async () => {
  const hookResult = await build({
    stdin: {
      contents: `import * as TestReact from 'react';
        import { useAwareness } from './frontend/presentation/use-awareness.ts';
        export { TestReact, useAwareness };`,
      resolveDir: root,
    },
    nodePaths: [join(root, "frontend/node_modules")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "fake-react",
        setup(builder) {
          builder.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "fake-react" }));
          builder.onLoad({ filter: /.*/, namespace: "fake-react" }, () => ({
            contents: FAKE_REACT_SOURCE,
            loader: "js",
          }));
        },
      },
    ],
  });
  const hookEntry = join(directory, "awareness-hook.mjs");
  await writeFile(hookEntry, hookResult.outputFiles[0].text);
  const { TestReact, useAwareness } = await import(pathToFileURL(hookEntry));

  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousBroadcastChannel = globalThis.BroadcastChannel;
  const previousWebSocket = globalThis.WebSocket;
  const sockets = [];
  class HookSocket {
    readyState = 0;
    onmessage = null;
    onclose = null;
    onerror = null;
    frames = [];
    closed = false;
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
    }
    send(text) {
      this.frames.push(JSON.parse(text));
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
    message(frame) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }
  globalThis.window = {
    location: { origin: "https://notes.example.invalid" },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.BroadcastChannel = class {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      this.closed = false;
    }
    close() {
      this.closed = true;
    }
    postMessage() {}
  };
  globalThis.WebSocket = HookSocket;

  let runner = null;
  try {
    const pendingSettings = [];
    const api = (path) => {
      assert.equal(path, "/settings/awareness");
      return new Promise((resolve, reject) => pendingSettings.push({ resolve, reject }));
    };
    const allowedSettings = {
      deployment_enabled: true,
      opt_out: false,
      scope: "editors_only",
    };
    const settle = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await tick();
    };
    const noteA = "00000000-0000-4000-8000-0000000000e1";
    const noteB = "00000000-0000-4000-8000-0000000000e2";
    const propsFor = (noteId, overrides = {}) => ({
      api,
      authenticated: true,
      sessionIdentity: "synthetic-session",
      workspaceId: AWARENESS_WORKSPACE,
      noteId,
      role: "editor",
      writable: true,
      displayName: "Alice",
      ...overrides,
    });
    const assertClean = (view = runner.current) => {
      assert.equal(view.status, "disabled");
      assert.deepEqual(view.participants, []);
      assert.equal(view.epoch, null);
      assert.equal(view.seq, 0);
    };
    const assertCleanFirstRender = () => assertClean(runner.firstRender);

    runner = createHookRunner(TestReact, useAwareness, propsFor(noteA));
    assert.equal(pendingSettings.length, 1);
    assertClean();
    assertCleanFirstRender();

    // Delayed settings on A, switched to B first: stale A settings must open no socket.
    runner.setProps(propsFor(noteB));
    assertCleanFirstRender();
    assertClean();
    assert.equal(pendingSettings.length, 2);
    pendingSettings[0].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 0);
    assertClean();
    pendingSettings[1].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 1);
    const socketB = sockets[0];
    assert.equal(socketB.url.includes(noteB), true);
    assert.equal(socketB.protocol, "graphstead-awareness-v1");
    assert.equal(runner.current.status, "connecting");
    assert.deepEqual(runner.current.participants, []);
    socketB.open();
    socketB.message(
      awarenessSnapshot({
        epoch: AWARENESS_EPOCH,
        seq: 2,
        participants: [awarenessParticipant(awarenessHandle(2), { display_name: "Bob" })],
      }),
    );
    assert.equal(runner.current.status, "live");
    assert.deepEqual(
      runner.current.participants.map((participant) => participant.display_name),
      ["Bob"],
    );
    assert.equal(runner.current.seq, 2);

    // Switch from live B to A with delayed settings: first render is empty and B leaves.
    runner.setProps(propsFor(noteA));
    assertCleanFirstRender();
    assertClean();
    assert.equal(socketB.closed, true);
    assert.equal(pendingSettings.length, 3);
    socketB.message(
      awarenessSnapshot({
        seq: 9,
        participants: [awarenessParticipant(awarenessHandle(2), { display_name: "Bob" })],
      }),
    );
    assertClean();
    pendingSettings[2].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 2);
    const socketA = sockets[1];
    assert.equal(socketA.url.includes(noteA), true);
    socketA.open();
    assert.equal(runner.current.status, "connecting");
    assert.deepEqual(runner.current.participants, []);
    assert.equal(runner.current.epoch, null);
    socketA.message(
      awarenessSnapshot({
        epoch: AWARENESS_EPOCH,
        seq: 5,
        participants: [awarenessParticipant(awarenessHandle(1), { display_name: "Alice" })],
      }),
    );
    assert.equal(runner.current.status, "live");
    assert.deepEqual(
      runner.current.participants.map((participant) => participant.display_name),
      ["Alice"],
    );
    assert.equal(runner.current.seq, 5);

    // Switch A -> B with delayed B snapshot: empty immediately, then connecting empty until snapshot.
    runner.setProps(propsFor(noteB));
    assertCleanFirstRender();
    assertClean();
    assert.equal(socketA.closed, true);
    assert.equal(pendingSettings.length, 4);
    pendingSettings[3].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 3);
    const socketB2 = sockets[2];
    assert.equal(socketB2.url.includes(noteB), true);
    socketB2.open();
    assert.equal(runner.current.status, "connecting");
    assert.deepEqual(runner.current.participants, []);
    assert.equal(runner.current.epoch, null);
    socketA.message(
      awarenessSnapshot({
        seq: 5,
        participants: [awarenessParticipant(awarenessHandle(1), { display_name: "Alice" })],
      }),
    );
    assert.deepEqual(runner.current.participants, []);
    socketB2.message(
      awarenessSnapshot({
        seq: 3,
        participants: [awarenessParticipant(awarenessHandle(3), { display_name: "Cara" })],
      }),
    );
    assert.equal(runner.current.status, "live");
    assert.deepEqual(
      runner.current.participants.map((participant) => participant.display_name),
      ["Cara"],
    );

    // Eligibility loss wipes on the first render and closes the active socket.
    runner.setProps(propsFor(noteB, { writable: false }));
    assertCleanFirstRender();
    assertClean();
    assert.equal(socketB2.closed, true);
    assert.equal(pendingSettings.length, 4);
    socketB2.message(
      awarenessSnapshot({
        seq: 4,
        participants: [awarenessParticipant(awarenessHandle(3), { display_name: "Cara" })],
      }),
    );
    assertClean();

    // Eligibility restoration also exposes a clean first render.
    runner.setProps(propsFor(noteB));
    assertCleanFirstRender();
    assertClean();
    assert.equal(pendingSettings.length, 5);
    pendingSettings[4].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 4);
    const socketB3 = sockets[3];
    socketB3.open();
    socketB3.message(
      awarenessSnapshot({
        seq: 6,
        participants: [awarenessParticipant(awarenessHandle(4), { display_name: "Dana" })],
      }),
    );
    assert.deepEqual(
      runner.current.participants.map((participant) => participant.display_name),
      ["Dana"],
    );
    // Cleanup wipes even when the scope key is unchanged (same note, effect dependency change).
    runner.setProps(propsFor(noteB, { allowInsecureLoopback: true }));
    assertClean();
    assert.equal(socketB3.closed, true);
    assert.equal(pendingSettings.length, 6);
    pendingSettings[5].resolve(allowedSettings);
    await settle();
    assert.equal(sockets.length, 5);
    const socketB4 = sockets[4];
    socketB4.open();
    socketB4.message(
      awarenessSnapshot({
        seq: 7,
        participants: [awarenessParticipant(awarenessHandle(5), { display_name: "Eve" })],
      }),
    );
    assert.deepEqual(
      runner.current.participants.map((participant) => participant.display_name),
      ["Eve"],
    );
    runner.unmount();
    assert.equal(socketB4.closed, true);
  } finally {
    if (runner) runner.unmount();
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    globalThis.BroadcastChannel = previousBroadcastChannel;
    globalThis.WebSocket = previousWebSocket;
  }
});
