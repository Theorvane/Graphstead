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
      export * from './frontend/application/collaboration-lifecycle.ts';
      export {CollaborationLifecycle as LateRegisteredLifecycle} from './frontend/application/collaboration-lifecycle.ts?late-registration';
      export {SourceReplica as LocalAdmissionReplica} from './frontend/adapters/web/collaboration-source.ts?local-admission';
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
  }}],
});
const output = join(directory, "client.mjs");
await writeFile(output, result.outputFiles[0].text);
const { SourceReplica, SourceSlice, sourceDelta, scalarText, Y, CollaborationSession, encodeBytes, decodeBytes, connectCollaboration, CollaborationLifecycle, LateRegisteredLifecycle } = await import(pathToFileURL(output));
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
