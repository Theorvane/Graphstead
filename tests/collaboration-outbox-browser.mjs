/** Real Chromium IndexedDB, Web Locks and BroadcastChannel verification for C2 #25.
 * Bundles the real collaboration outbox/tabs/service modules into a temporary
 * scratch directory served over loopback HTTP, then drives real browser pages.
 * Synthetic operation payloads and transport acknowledgements are fixture data:
 * this is not live WSS/backend, identity or full-stack acceptance evidence.
 * Run with:
 *   GRAPHSTEAD_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
 *     node tests/collaboration-outbox-browser.mjs
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../frontend/node_modules/esbuild/lib/main.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let scratch;
let server;
let origin;

const fixtureSource = `
import {
  IndexedDbOutboxStorage,
  validateOutboxRecord,
} from './frontend/adapters/web/collaboration-outbox.ts';
import {
  BrowserMultiTabCoordinator,
} from './frontend/adapters/web/collaboration-tabs.ts';
import {
  OfflineOutboxCoordinator,
} from './frontend/application/collaboration-outbox-service.ts';
import {
  createCollaborationFeatureGuard,
  DEFAULT_COLLABORATION_FLAGS,
} from './frontend/application/collaboration-feature-guard.ts';
import { encodeBytes, decodeBytes } from './frontend/adapters/web/collaboration-codec.ts';

const instances = {};
const logs = {};
const gates = {};
const state = {};

function makeGate(name) {
  let resolveGate;
  const promise = new Promise((resolve) => {
    resolveGate = resolve;
  });
  gates[name] = { promise, resolve: resolveGate };
}

function releaseGate(name, value = true) {
  const gate = gates[name];
  if (!gate) throw new Error('missing gate ' + name);
  gate.resolve(value);
}

function makeAuth(options = {}) {
  return {
    check: async () => options.authorized !== false,
    consented: () => options.consented !== false,
  };
}

function encodeText(text) {
  return encodeBytes(new TextEncoder().encode(text));
}

function decodeText(payload) {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    decodeBytes(payload, 384 * 1024),
  );
}

function makeCoordinator(id, config) {
  const auth = makeAuth(config.auth || {});
  const storage =
    config.storage ||
    new IndexedDbOutboxStorage(config.scope, config.replicaId, auth);
  const guard =
    config.guard ||
    createCollaborationFeatureGuard(
      config.flags || {
        offlineOutboxEnabled: true,
        multiTabLeaseEnabled: config.multiTabLease !== false,
      },
    );
  const log = [];
  logs[id] = log;
  let seq = 0;
  let tabs = config.tabs || null;
  if (tabs === 'real') {
    tabs = new BrowserMultiTabCoordinator({});
    instances[id + ':tabs'] = tabs;
  }
  if (config.holdFirstSend) makeGate('send:' + id);
  const coordinator = new OfflineOutboxCoordinator({
    scope: config.scope,
    replicaId: config.replicaId,
    role: config.role || 'editor',
    writable: config.writable !== false,
    consented: () => config.consented !== false,
    storage,
    tabs,
    guard,
    online: config.online !== false,
    flushLeaseTtlMs: config.flushLeaseTtlMs || 30000,
    transport: {
      async sendOperation(operation, leaseToken) {
        log.push({
          event: 'send',
          operationId: operation.operationId,
          clientSeq: operation.clientSeq,
          payload: operation.payload,
          payloadBytes: operation.payloadBytes,
          leaseToken,
          sentAt: Date.now(),
        });
        if (
          config.holdFirstSend &&
          log.filter((entry) => entry.event === 'send').length === 1
        ) {
          await gates['send:' + id].promise;
        }
        seq += 1;
        return {
          kind: 'acked',
          receipt: {
            operationId: operation.operationId,
            serverSeq: seq,
            canonicalRevision: seq + 1,
          },
        };
      },
    },
  });
  instances[id] = coordinator;
  return coordinator;
}

window.c2 = {
  ready: true,
  DEFAULT_COLLABORATION_FLAGS,
  createCollaborationFeatureGuard,
  IndexedDbOutboxStorage,
  OfflineOutboxCoordinator,
  BrowserMultiTabCoordinator,
  validateOutboxRecord,
  encodeText,
  decodeText,
  instances,
  logs,
  gates,
  state,
  makeGate,
  releaseGate,
  makeAuth,
  makeCoordinator,
};
`;

let browser;
let context;
const pages = [];
const pageErrors = [];
let checks = 0;
const scenarioCounts = {};
const check = (label, condition) => {
  assert.ok(condition, label);
  checks++;
  console.log(`PASS ${label}`);
};
const recordScenario = (name, before) => {
  scenarioCounts[name] = checks - before;
};
const openPage = async () => {
  const page = await context.newPage();
  pages.push(page);
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.c2?.ready === true);
  return page;
};
const waitForLockReleased = async (page, lockName) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const held = await page.evaluate(async (name) => {
      const snapshot = await navigator.locks.query();
      return [...snapshot.held, ...snapshot.pending].some((lock) => lock.name === name);
    }, lockName);
    if (!held) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`lock remained held: ${lockName}`);
};
const uuid = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const epoch = uuid(1);

let failure;
try {
  scratch = await mkdtemp(join(tmpdir(), "graphstead-c2-outbox-browser-"));
  await build({
    stdin: {
      contents: fixtureSource,
      loader: "ts",
      resolveDir: root,
      sourcefile: "collaboration-outbox-browser-fixture.ts",
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    target: ["chrome120"],
    outfile: join(scratch, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  await writeFile(
    join(scratch, "index.html"),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>C2 outbox real browser fixture</title></head><body><p id="status">Synthetic C2 outbox browser fixture</p><script type="module" src="/fixture.js"></script></body></html>`,
  );
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file =
      pathname === "/" ? "index.html" : pathname === "/fixture.js" ? "fixture.js" : null;
    if (!file) {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Not found");
      return;
    }
    try {
      const body = await readFile(join(scratch, file));
      response.writeHead(200, {
        "Content-Type": file.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Not found");
    }
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = await import(
    process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright"
  );
  browser = await chromium.launch({
    headless: true,
    ...(process.env.GRAPHSTEAD_CHROMIUM
      ? { executablePath: process.env.GRAPHSTEAD_CHROMIUM }
      : {}),
  });
  context = await browser.newContext();

  const first = await openPage();
  const environment = await first.evaluate(async () => {
    const locks = await navigator.locks.query();
    return {
      secureContext: window.isSecureContext,
      indexedDb: typeof indexedDB,
      webLocks: typeof navigator.locks?.request,
      broadcastChannel: typeof BroadcastChannel,
      userAgent: navigator.userAgent,
      heldLocks: locks.held.length,
    };
  });
  check("real browser runs on secure loopback context", origin.startsWith("http://127.0.0.1:") && environment.secureContext);
  check("real browser exposes real IndexedDB", environment.indexedDb === "object");
  check("real browser exposes real Web Locks", environment.webLocks === "function");
  check("real browser exposes real BroadcastChannel", environment.broadcastChannel === "function");

  // (a) Real IndexedDB durability across a complete page reload.
  const beforeA = checks;
  const scopeA = {
    account: uuid(101),
    workspace: uuid(102),
    note: uuid(103),
    epoch,
  };
  const replicaA = uuid(201);
  const opA = [uuid(301), uuid(302), uuid(303)];
  const payloadTextsA = [
    "\ufeff---\r\nlabel: Cafe\u0301\r\n---\r\n\r\n👩‍💻 Hello 별\r\n[[id:synthetic|별]]\n<Component />\r",
    "\ufeff# 제목\r\n\r\nSecond line with combining e\u0301 and emoji 🧪.\r\n",
    "Plain Markdown  \r\n\r\n- item ★\r\n\tTabbed\r\n",
  ];
  const payloadBase64A = payloadTextsA.map((text) =>
    Buffer.from(text, "utf8").toString("base64"),
  );
  const pageA = await openPage();
  const seededA = await pageA.evaluate(
    async ({ scope, replicaId, opIds, payloadTexts }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("a-enqueue", { scope, replicaId });
      const payloads = payloadTexts.map((text) => c.encodeText(text));
      const statuses = [];
      for (let index = 0; index < payloads.length; index++) {
        const result = await coordinator.enqueue({
          operationId: opIds[index],
          payload: payloads[index],
          baseRevision: 1,
        });
        statuses.push(result.status);
      }
      const duplicate = await coordinator.enqueue({
        operationId: opIds[0],
        payload: payloads[0],
        baseRevision: 1,
      });
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const record = await storage.load();
      return {
        statuses,
        duplicate: duplicate.status,
        pendingCount: coordinator.state.pendingCount,
        sendCount: c.logs["a-enqueue"].length,
        encodedPayloads: payloads,
        nextClientSeq: record.nextClientSeq,
        validSize: c.validateOutboxRecord(record, scope, replicaId) > 0,
        entries: record.entries.map((entry) => ({
          status: entry.status,
          operationId: entry.operation.operationId,
          clientSeq: entry.operation.clientSeq,
          payload: entry.operation.payload,
          payloadBytes: entry.operation.payloadBytes,
          decoded: c.decodeText(entry.operation.payload),
        })),
      };
    },
    { scope: scopeA, replicaId: replicaA, opIds: opA, payloadTexts: payloadTextsA },
  );
  check("scenario a enqueues all lossless payloads", JSON.stringify(seededA.statuses) === JSON.stringify(["enqueued", "enqueued", "enqueued"]));
  check("scenario a duplicate idempotency key ignored before reload", seededA.duplicate === "duplicate_ignored" && seededA.pendingCount === 3);
  check("scenario a did not flush before reload", seededA.sendCount === 0);
  check("scenario a real IndexedDB record validates and has three pending entries", seededA.validSize && seededA.nextClientSeq === 4 && seededA.entries.length === 3);
  check("scenario a real IndexedDB keeps strict queue order and exact payload bytes", seededA.entries.every((entry, index) => entry.status === "pending" && entry.operationId === opA[index] && entry.clientSeq === index + 1 && entry.payload === payloadBase64A[index] && entry.payloadBytes === Buffer.byteLength(payloadTextsA[index], "utf8") && entry.decoded === payloadTextsA[index]));

  await pageA.reload();
  await pageA.waitForFunction(() => window.c2?.ready === true);
  const reloadedA = await pageA.evaluate(
    async ({ scope, replicaId, opIds, encodedPayloads }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("a-reload", { scope, replicaId });
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const before = await storage.load();
      const restoredState = await coordinator.restore();
      const pending = coordinator.pendingOperations.map((operation) => ({
        operationId: operation.operationId,
        clientSeq: operation.clientSeq,
        payload: operation.payload,
        payloadBytes: operation.payloadBytes,
        decoded: c.decodeText(operation.payload),
      }));
      const duplicate = await coordinator.enqueue({
        operationId: opIds[0],
        payload: encodedPayloads[0],
      });
      let conflict = false;
      try {
        await coordinator.enqueue({
          operationId: opIds[0],
          payload: c.encodeText("conflicting payload"),
        });
      } catch (error) {
        conflict = /Conflicting payload/.test(error.message);
      }
      const flushResult = await coordinator.flush();
      const sent = c.logs["a-reload"].map((entry) => ({
        operationId: entry.operationId,
        clientSeq: entry.clientSeq,
        payload: entry.payload,
        decoded: entry.payload ? c.decodeText(entry.payload) : null,
        leaseToken: entry.leaseToken,
      }));
      const after = await storage.load();
      const secondFlush = await coordinator.flush();
      const sentAfterRepeat = c.logs["a-reload"].map((entry) => ({
        operationId: entry.operationId,
        clientSeq: entry.clientSeq,
        payload: entry.payload,
      }));
      return {
        beforeEntries: before.entries.map((entry) => ({
          status: entry.status,
          operationId: entry.operation.operationId,
          clientSeq: entry.operation.clientSeq,
          payload: entry.operation.payload,
        })),
        beforeNextClientSeq: before.nextClientSeq,
        beforeReceipts: before.receipts.length,
        restoredState,
        pending,
        duplicate: duplicate.status,
        conflict,
        flushResult,
        sent,
        secondFlush,
        sentAfterRepeat,
        afterEntries: after.entries.length,
        afterReceipts: after.receipts.map((receipt) => receipt.operationId),
        afterCommittedServerSeq: after.committedServerSeq,
        afterCanonicalRevision: after.committedRevision,
      };
    },
    { scope: scopeA, replicaId: replicaA, opIds: opA, encodedPayloads: seededA.encodedPayloads },
  );
  check("scenario a full reload preserves real IndexedDB queue and cursor", reloadedA.beforeEntries.length === 3 && reloadedA.beforeNextClientSeq === 4 && reloadedA.beforeReceipts === 0 && reloadedA.beforeEntries.every((entry, index) => entry.status === "pending" && entry.operationId === opA[index] && entry.clientSeq === index + 1 && entry.payload === payloadBase64A[index]));
  check("scenario a restore reports local pending without silent loss", reloadedA.restoredState.state === "local_pending" && reloadedA.restoredState.pendingCount === 3 && reloadedA.restoredState.awareness === "disabled");
  check("scenario a restored operations preserve exact order, keys and Unicode/CRLF/BOM bytes", reloadedA.pending.length === 3 && reloadedA.pending.every((operation, index) => operation.operationId === opA[index] && operation.clientSeq === index + 1 && operation.payload === payloadBase64A[index] && operation.decoded === payloadTextsA[index] && operation.payloadBytes === Buffer.byteLength(payloadTextsA[index], "utf8")));
  check("scenario a idempotency keys still deduplicate and reject conflicting bytes after reload", reloadedA.duplicate === "duplicate_ignored" && reloadedA.conflict);
  check("scenario a flush drains exact FIFO order with zero silent loss", reloadedA.flushResult.flushedCount === 3 && reloadedA.sent.length === 3 && reloadedA.sent.every((entry, index) => entry.operationId === opA[index] && entry.clientSeq === index + 1 && entry.payload === payloadBase64A[index] && entry.decoded === payloadTextsA[index]));
  check("scenario a ack advances durable state without claiming indexing", reloadedA.flushResult.state.state === "durable_committed" && reloadedA.flushResult.state.durableHeadSeq === 3 && reloadedA.flushResult.state.canonicalRevision === 4 && reloadedA.flushResult.state.indexedRevision === null && reloadedA.flushResult.state.pendingCount === 0);
  check("scenario a durable IndexedDB record keeps all receipts after flush", reloadedA.afterEntries === 0 && JSON.stringify(reloadedA.afterReceipts) === JSON.stringify(opA) && reloadedA.afterCommittedServerSeq === 3 && reloadedA.afterCanonicalRevision === 4);
  check("scenario a repeat flush is empty and sends no duplicate", reloadedA.secondFlush.flushedCount === 0 && reloadedA.secondFlush.skippedReason === "empty" && reloadedA.sentAfterRepeat.length === 3 && reloadedA.sentAfterRepeat.every((entry, index) => entry.operationId === opA[index] && entry.clientSeq === index + 1 && entry.payload === payloadBase64A[index]) && new Set(reloadedA.sentAfterRepeat.map((entry) => entry.operationId)).size === 3);
  recordScenario("a-indexeddb-full-reload", beforeA);

  // (b) Real Web Locks multi-tab exclusive flush lease.
  const beforeB = checks;
  const scopeB1 = {
    account: uuid(111),
    workspace: uuid(112),
    note: uuid(113),
    epoch,
  };
  const replicaB1A = uuid(211);
  const replicaB1B = uuid(212);
  const opB1A = [uuid(311), uuid(312)];
  const opB1B = [uuid(313), uuid(314)];
  const lockB1 = `graphstead:outbox:${scopeB1.workspace}:${scopeB1.note}:${scopeB1.epoch}`;
  const pageB1A = await openPage();
  const pageB1B = await openPage();
  const statusB1A = await pageB1A.evaluate(
    async ({ scope, replicaId, opIds }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("b1a", {
        scope,
        replicaId,
        tabs: "real",
        holdFirstSend: true,
        flushLeaseTtlMs: 30000,
      });
      for (let index = 0; index < opIds.length; index++) {
        await coordinator.enqueue({
          operationId: opIds[index],
          payload: c.encodeText("Tab A lossless payload " + index + " \ufeff\r\n👩‍💻"),
        });
      }
      c.state.b1aFlush = coordinator.flush();
      return coordinator.state.pendingCount;
    },
    { scope: scopeB1, replicaId: replicaB1A, opIds: opB1A },
  );
  await pageB1A.waitForFunction(() => window.c2.logs.b1a.some((entry) => entry.event === "send"));
  const statusB1B = await pageB1B.evaluate(
    async ({ scope, replicaId, opIds }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("b1b", {
        scope,
        replicaId,
        tabs: "real",
        flushLeaseTtlMs: 30000,
      });
      for (let index = 0; index < opIds.length; index++) {
        await coordinator.enqueue({
          operationId: opIds[index],
          payload: c.encodeText("Tab B lossless payload " + index + " 별\r\n"),
        });
      }
      const blocked = await coordinator.flush();
      const locks = await navigator.locks.query();
      return {
        pendingCount: coordinator.state.pendingCount,
        blocked,
        sentWhileBlocked: c.logs.b1b.length,
        heldLocks: locks.held.map((lock) => lock.name),
      };
    },
    { scope: scopeB1, replicaId: replicaB1B, opIds: opB1B },
  );
  check("scenario b both real tabs own pending queues before contention", statusB1A === 2 && statusB1B.pendingCount === 2);
  check("scenario b second real tab yields cleanly on held Web Lock", statusB1B.blocked.flushedCount === 0 && statusB1B.blocked.skippedReason === "lease_held_by_peer" && statusB1B.sentWhileBlocked === 0 && statusB1B.pendingCount === 2);
  check("scenario b real navigator.locks.query shows first tab holds exclusive lease", statusB1B.heldLocks.includes(lockB1));
  await pageB1A.evaluate(() => window.c2.releaseGate("send:b1a"));
  const finishedB1A = await pageB1A.evaluate(async () => {
    const result = await window.c2.state.b1aFlush;
    const locks = await navigator.locks.query();
    return {
      result,
      sent: window.c2.logs.b1a.map((entry) => entry.operationId),
      heldLocks: locks.held.map((lock) => lock.name),
    };
  });
  check("scenario b lease owner flushes all its operations after release", finishedB1A.result.flushedCount === 2 && JSON.stringify(finishedB1A.sent) === JSON.stringify(opB1A) && finishedB1A.heldLocks.length === 0);
  await waitForLockReleased(pageB1B, lockB1);
  const finishedB1B = await pageB1B.evaluate(async () => {
    const coordinator = window.c2.instances.b1b;
    const result = await coordinator.flush();
    const locks = await navigator.locks.query();
    return {
      result,
      sent: window.c2.logs.b1b.map((entry) => entry.operationId),
      heldLocks: locks.held.map((lock) => lock.name),
    };
  });
  check("scenario b surviving tab takes lease after release and drains its queue without duplicates", finishedB1B.result.flushedCount === 2 && JSON.stringify(finishedB1B.sent) === JSON.stringify(opB1B) && finishedB1B.heldLocks.length === 0);
  check("scenario b total sends contain no duplicate operation ids", new Set([...finishedB1A.sent, ...finishedB1B.sent]).size === 4 && finishedB1A.sent.every((id) => opB1A.includes(id)) && finishedB1B.sent.every((id) => opB1B.includes(id)));

  const scopeB2 = {
    account: uuid(121),
    workspace: uuid(122),
    note: uuid(123),
    epoch,
  };
  const replicaB2 = uuid(221);
  const opB2 = [uuid(321), uuid(322)];
  const lockB2 = `graphstead:outbox:${scopeB2.workspace}:${scopeB2.note}:${scopeB2.epoch}`;
  const pageB2A = await openPage();
  const pageB2B = await openPage();
  await pageB2A.evaluate(
    async ({ scope, replicaId, opIds }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("b2a", {
        scope,
        replicaId,
        tabs: "real",
        holdFirstSend: true,
        flushLeaseTtlMs: 30000,
      });
      for (let index = 0; index < opIds.length; index++) {
        await coordinator.enqueue({
          operationId: opIds[index],
          payload: c.encodeText("Crash takeover payload " + index + "\r\n\uFEFF🧪"),
        });
      }
    },
    { scope: scopeB2, replicaId: replicaB2, opIds: opB2 },
  );
  await pageB2B.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("b2b", {
        scope,
        replicaId,
        tabs: "real",
        flushLeaseTtlMs: 30000,
      });
      window.c2.state.b2bRestored = await coordinator.restore();
    },
    { scope: scopeB2, replicaId: replicaB2 },
  );
  await pageB2A.evaluate(() => {
    window.c2.state.b2aFlush = window.c2.instances.b2a.flush();
  });
  await pageB2A.waitForFunction(() => window.c2.logs.b2a.some((entry) => entry.event === "send"));
  const blockedB2 = await pageB2B.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const coordinator = c.instances.b2b;
      const blocked = await coordinator.flush();
      const locks = await navigator.locks.query();
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const persisted = await storage.load();
      return {
        restoredState: c.state.b2bRestored,
        blocked,
        sentWhileBlocked: c.logs.b2b.length,
        heldLocks: locks.held.map((lock) => lock.name),
        persisted: persisted.entries.map((entry) => ({
          status: entry.status,
          operationId: entry.operation.operationId,
          clientSeq: entry.operation.clientSeq,
        })),
      };
    },
    { scope: scopeB2, replicaId: replicaB2 },
  );
  check("scenario b second tab restores durable queue then yields to lock owner", blockedB2.restoredState.pendingCount === 2 && blockedB2.blocked.skippedReason === "lease_held_by_peer" && blockedB2.sentWhileBlocked === 0);
  check("scenario b owner in-flight transition is durable in real IndexedDB", blockedB2.persisted.length === 2 && blockedB2.persisted[0].status === "in_flight" && blockedB2.persisted[0].operationId === opB2[0] && blockedB2.persisted[1].status === "pending" && blockedB2.persisted[1].operationId === opB2[1]);
  check("scenario b real lock is held by closing owner before takeover", blockedB2.heldLocks.includes(lockB2));
  const ownerLogB2 = await pageB2A.evaluate(() =>
    window.c2.logs.b2a.map((entry) => entry.operationId),
  );
  check("scenario b closing owner sent only the first op before takeover", ownerLogB2.length === 1 && ownerLogB2[0] === opB2[0]);
  await pageB2A.close();
  await waitForLockReleased(pageB2B, lockB2);
  const takeoverB2 = await pageB2B.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const coordinator = c.instances.b2b;
      const restored = await coordinator.restore();
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const afterRecovery = await storage.load();
      const flushResult = await coordinator.flush();
      const afterFlush = await storage.load();
      return {
        restored,
        recoveredEntries: afterRecovery.entries.map((entry) => ({
          status: entry.status,
          operationId: entry.operation.operationId,
          clientSeq: entry.operation.clientSeq,
        })),
        flushResult,
        sent: c.logs.b2b.map((entry) => entry.operationId),
        afterFlushEntries: afterFlush.entries.length,
        afterFlushReceipts: afterFlush.receipts.map((receipt) => receipt.operationId),
      };
    },
    { scope: scopeB2, replicaId: replicaB2 },
  );
  check("scenario b closing owner releases real Web Lock so surviving tab takes over", takeoverB2.restored.pendingCount === 2 && takeoverB2.recoveredEntries.every((entry) => entry.status === "pending") && takeoverB2.flushResult.flushedCount === 2);
  check("scenario b surviving tab drains crashed in-flight op with original idempotency key in FIFO order", JSON.stringify(takeoverB2.sent) === JSON.stringify(opB2) && takeoverB2.afterFlushEntries === 0 && JSON.stringify(takeoverB2.afterFlushReceipts) === JSON.stringify(opB2));
  check("scenario b no concurrent duplicate sends occurred while owner held the lock", ownerLogB2.length === 1 && blockedB2.sentWhileBlocked === 0 && new Set(takeoverB2.sent).size === 2);
  recordScenario("b-web-locks-multi-tab", beforeB);

  // (c) Real BroadcastChannel opaque invalidation across two real tabs.
  const beforeC = checks;
  const scopeC = {
    account: uuid(131),
    workspace: uuid(132),
    note: uuid(133),
    epoch,
  };
  const pageC1 = await openPage();
  const pageC2 = await openPage();
  const setupC = await pageC2.evaluate(
    ({ scope, replicaId }) => {
      const c = window.c2;
      c.makeCoordinator("c2", {
        scope,
        replicaId,
        tabs: "real",
      });
      c.state.c2Events = [];
      c.instances["c2:tabs"].onInvalidation((event) => c.state.c2Events.push(event));
      c.state.rawFrames = [];
      c.state.rawChannel = new BroadcastChannel("graphstead-outbox-invalidation-v1");
      c.state.rawChannel.onmessage = (event) => c.state.rawFrames.push(event.data);
      return { mode: c.instances["c2:tabs"].mode };
    },
    { scope: scopeC, replicaId: uuid(231) },
  );
  const setupC1 = await pageC1.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      c.state.c1Events = [];
      c.makeCoordinator("c1", {
        scope,
        replicaId,
        tabs: "real",
      });
      c.instances["c1:tabs"].onInvalidation((event) => c.state.c1Events.push(event));
      c.state.forbiddenMarkers = [
        "Synthetic secret note body",
        "owner@example.invalid",
        "synthetic-csrf-token",
        "Bearer",
        "user-42",
        "00000000-0000-4000-8000-000000000131",
        "00000000-0000-4000-8000-000000000132",
        "00000000-0000-4000-8000-000000000133",
        "00000000-0000-4000-8000-000000000001",
      ];
      c.instances["c1:tabs"].broadcastInvalidation("outbox_updated");
      c.instances["c1:tabs"].broadcastInvalidation("epoch_changed");
      return { mode: c.instances["c1:tabs"].mode };
    },
    { scope: scopeC, replicaId: uuid(232) },
  );
  await pageC2.waitForFunction(
    () => window.c2.state.rawFrames.length === 2 && window.c2.state.c2Events.length === 2,
  );
  const receivedC = await pageC2.evaluate(() => {
    const c = window.c2;
    return {
      rawFrames: c.state.rawFrames,
      events: c.state.c2Events,
    };
  });
  const c1Events = await pageC1.evaluate(() => window.c2.state.c1Events.length);
  check("scenario c real tabs report web-locks-and-broadcast mode", setupC.mode === "web-locks-and-broadcast" && setupC1.mode === "web-locks-and-broadcast");
  check("scenario c real BroadcastChannel delivers invalidation to peer tab only", receivedC.events.length === 2 && JSON.stringify(receivedC.events.map((event) => [event.reason, event.seq])) === JSON.stringify([["outbox_updated", 1], ["epoch_changed", 2]]) && c1Events === 0);
  check("scenario c raw wire frames expose only type, reason, senderId and seq", receivedC.rawFrames.length === 2 && receivedC.rawFrames.every((frame) => JSON.stringify(Object.keys(frame).sort()) === JSON.stringify(["reason", "senderId", "seq", "type"]) && frame.type === "collaboration-invalidation-v1" && typeof frame.senderId === "string" && frame.senderId.length > 0 && Number.isSafeInteger(frame.seq)));
  check("scenario c raw BroadcastChannel payload leaks no note text, identity or credentials", receivedC.rawFrames.every((frame) => {
    const raw = JSON.stringify(frame);
    return receivedC.events[0].senderId === frame.senderId && frame.senderId !== scopeC.account && frame.senderId !== scopeC.workspace && frame.senderId !== scopeC.note && ["Synthetic secret note body", "owner@example.invalid", "synthetic-csrf-token", "Bearer", "user-42", scopeC.account, scopeC.workspace, scopeC.note, scopeC.epoch].every((marker) => !raw.includes(marker));
  }));

  const fallbackPage = await openPage();
  const fallback = await fallbackPage.evaluate(async () => {
    const c = window.c2;
    const originalBroadcastChannel = globalThis.BroadcastChannel;
    const originalLocks = navigator.locks;
    const stub = (target, key, value) => {
      Object.defineProperty(target, key, {
        configurable: true,
        writable: true,
        value,
      });
    };
    stub(globalThis, "BroadcastChannel", undefined);
    stub(navigator, "locks", undefined);
    const none = new c.BrowserMultiTabCoordinator({});
    const noneMode = none.mode;
    const noneLease = await none.tryAcquireFlushLease("fallback:resource", 5000);
    const noneBlocked = await none.tryAcquireFlushLease("fallback:resource", 5000);
    none.broadcastInvalidation("permission_lost");
    await noneLease.lease.release();
    const noneReacquired = await none.tryAcquireFlushLease("fallback:resource", 5000);
    await noneReacquired.lease.release();
    none.close();
    const noneClosed = await none.tryAcquireFlushLease("fallback:resource");

    stub(globalThis, "BroadcastChannel", originalBroadcastChannel);
    stub(navigator, "locks", undefined);
    const broadcastOnly = new c.BrowserMultiTabCoordinator({
      channelName: "graphstead-c2-fallback-v1",
    });
    const broadcastOnlyMode = broadcastOnly.mode;
    const broadcastLease = await broadcastOnly.tryAcquireFlushLease("fallback:bo", 5000);
    const broadcastBlocked = await broadcastOnly.tryAcquireFlushLease("fallback:bo", 5000);
    broadcastOnly.broadcastInvalidation("outbox_updated");
    await broadcastLease.lease.release();
    broadcastOnly.close();

    stub(globalThis, "BroadcastChannel", undefined);
    stub(navigator, "locks", originalLocks);
    const locksOnly = new c.BrowserMultiTabCoordinator({});
    const locksOnlyMode = locksOnly.mode;
    const lockLease = await locksOnly.tryAcquireFlushLease("fallback:lo", 5000);
    const lockBlocked = await locksOnly.tryAcquireFlushLease("fallback:lo", 5000);
    locksOnly.broadcastInvalidation("outbox_updated");
    await lockLease.lease.release();
    locksOnly.close();

    stub(globalThis, "BroadcastChannel", originalBroadcastChannel);
    stub(navigator, "locks", originalLocks);
    return {
      noneMode,
      noneLease: noneLease.acquired,
      noneBlocked,
      noneReacquired: noneReacquired.acquired,
      noneClosed,
      broadcastOnlyMode,
      broadcastLease: broadcastLease.acquired,
      broadcastBlocked,
      locksOnlyMode,
      lockLease: lockLease.acquired,
      lockBlocked,
      restored: {
        broadcastChannel: typeof BroadcastChannel === "function",
        locks: typeof navigator.locks?.request === "function",
      },
    };
  });
  check("scenario c missing BroadcastChannel falls back safely to web-locks-only or noop", fallback.broadcastOnlyMode === "broadcast-only" && fallback.locksOnlyMode === "web-locks-only" && fallback.noneMode === "noop-fallback");
  check("scenario c noop fallback keeps local mutex lease and safe broadcast no-op", fallback.noneLease === true && fallback.noneBlocked.acquired === false && fallback.noneBlocked.reason === "held_by_peer" && fallback.noneReacquired === true && fallback.noneClosed.acquired === false && fallback.noneClosed.reason === "closed");
  check("scenario c broadcast-only fallback keeps local mutex without Web Locks", fallback.broadcastLease === true && fallback.broadcastBlocked.acquired === false && fallback.broadcastBlocked.reason === "held_by_peer");
  check("scenario c locks-only fallback honors real exclusive Web Lock", fallback.lockLease === true && fallback.lockBlocked.acquired === false && fallback.lockBlocked.reason === "held_by_peer");
  check("scenario c fallback stubs restore real browser APIs", fallback.restored.broadcastChannel && fallback.restored.locks);
  recordScenario("c-broadcastchannel-opaque-fallback", beforeC);

  // (d) Epoch invalidation and recovery bytes in real IndexedDB.
  const beforeD = checks;
  const scopeD1 = {
    account: uuid(141),
    workspace: uuid(142),
    note: uuid(143),
    epoch,
  };
  const replicaD1 = uuid(241);
  const opD1 = [uuid(341), uuid(342)];
  const payloadTextsD1 = [
    "\ufeffRecovery one\r\nCafe\u0301 👩‍💻\r\n",
    "\ufeffRecovery two\r\n별 ★\r\n",
  ];
  const payloadBase64D1 = payloadTextsD1.map((text) =>
    Buffer.from(text, "utf8").toString("base64"),
  );
  const pageD1 = await openPage();
  await pageD1.evaluate(
    async ({ scope, replicaId, opIds, payloadTexts }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("d1", {
        scope,
        replicaId,
        tabs: "real",
        holdFirstSend: true,
        flushLeaseTtlMs: 30000,
      });
      for (let index = 0; index < payloadTexts.length; index++) {
        await coordinator.enqueue({
          operationId: opIds[index],
          payload: c.encodeText(payloadTexts[index]),
        });
      }
      c.state.d1Flush = coordinator.flush();
    },
    { scope: scopeD1, replicaId: replicaD1, opIds: opD1, payloadTexts: payloadTextsD1 },
  );
  await pageD1.waitForFunction(() => window.c2.logs.d1.some((entry) => entry.event === "send"));
  const midFlushD1 = await pageD1.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const coordinator = c.instances.d1;
      const epochState = await coordinator.handleEpochChanged(
        "Epoch rotated mid flush",
        7,
      );
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const persisted = await storage.load();
      const exported = await coordinator.exportRejectedOperations(async () => true);
      c.releaseGate("send:d1");
      const flushResult = await c.state.d1Flush;
      const afterFlush = await storage.load();
      return {
        epochState,
        persisted: {
          haltedReason: persisted.haltedReason,
          canonicalRevision: persisted.committedRevision,
          entries: persisted.entries.map((entry) => ({
            status: entry.status,
            rejectionCode: entry.rejectionCode,
            operationId: entry.operation.operationId,
            payload: entry.operation.payload,
          })),
        },
        exported: exported.map((record) => ({
          operationId: record.operation.operationId,
          code: record.code,
          payload: record.operation.payload,
          decoded: c.decodeText(record.operation.payload),
        })),
        flushResult,
        afterFlushEntries: afterFlush.entries.map((entry) => ({
          status: entry.status,
          rejectionCode: entry.rejectionCode,
          payload: entry.operation.payload,
        })),
        sent: c.logs.d1.map((entry) => entry.operationId),
      };
    },
    { scope: scopeD1, replicaId: replicaD1 },
  );
  check("scenario d mid-flush epoch invalidation halts and rejects retained ops", midFlushD1.epochState.state === "failed" && midFlushD1.epochState.halted && midFlushD1.epochState.writable === false && midFlushD1.epochState.pendingCount === 0 && midFlushD1.epochState.lastFailureCode === "epoch_changed" && midFlushD1.epochState.rejectedOperations.length === 2);
  check("scenario d mid-flush real IndexedDB persists rejected ops and never wipes bytes", midFlushD1.persisted.haltedReason === "epoch_changed" && midFlushD1.persisted.canonicalRevision >= 7 && midFlushD1.persisted.entries.length === 2 && midFlushD1.persisted.entries.every((entry, index) => entry.status === "rejected" && entry.rejectionCode === "epoch_changed" && entry.operationId === opD1[index] && entry.payload === payloadBase64D1[index]));
  check("scenario d mid-flush synchronous export preserves exact payloads", midFlushD1.exported.length === 2 && midFlushD1.exported.every((record, index) => record.operationId === opD1[index] && record.code === "epoch_changed" && record.payload === payloadBase64D1[index] && record.decoded === payloadTextsD1[index]));
  check("scenario d mid-flush stale transport ack cannot commit or send later ops", midFlushD1.flushResult.flushedCount === 0 && midFlushD1.flushResult.skippedReason === "halted" && midFlushD1.sent.length === 1 && midFlushD1.sent[0] === opD1[0] && midFlushD1.afterFlushEntries.length === 2 && midFlushD1.afterFlushEntries.every((entry) => entry.status === "rejected" && entry.rejectionCode === "epoch_changed"));

  await pageD1.reload();
  await pageD1.waitForFunction(() => window.c2?.ready === true);
  const reloadD1 = await pageD1.evaluate(
    async ({ scope, replicaId, newOpId }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("d1-reload", { scope, replicaId });
      const restored = await coordinator.restore();
      const exported = await coordinator.exportRejectedOperations(async () => true);
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const persisted = await storage.load();
      const flushResult = await coordinator.flush();
      let enqueueError = null;
      try {
        await coordinator.enqueue({
          operationId: newOpId,
          payload: c.encodeText("old epoch write"),
        });
      } catch (error) {
        enqueueError = error.message;
      }
      return {
        restored,
        exported: exported.map((record) => ({
          operationId: record.operation.operationId,
          payload: record.operation.payload,
          decoded: c.decodeText(record.operation.payload),
        })),
        persistedEntries: persisted.entries.map((entry) => ({
          status: entry.status,
          rejectionCode: entry.rejectionCode,
          operationId: entry.operation.operationId,
          payload: entry.operation.payload,
        })),
        flushResult,
        enqueueError,
        sent: c.logs["d1-reload"].length,
      };
    },
    { scope: scopeD1, replicaId: replicaD1, newOpId: uuid(343) },
  );
  check("scenario d mid-flush rejected ops survive full reload in real IndexedDB", reloadD1.restored.state === "failed" && reloadD1.restored.halted && reloadD1.restored.lastFailureCode === "epoch_changed" && reloadD1.restored.rejectedOperations.length === 2 && reloadD1.persistedEntries.length === 2 && reloadD1.persistedEntries.every((entry, index) => entry.status === "rejected" && entry.rejectionCode === "epoch_changed" && entry.operationId === opD1[index] && entry.payload === payloadBase64D1[index]));
  check("scenario d rejected recovery export after reload returns exact bytes", reloadD1.exported.length === 2 && reloadD1.exported.every((record, index) => record.operationId === opD1[index] && record.payload === payloadBase64D1[index] && record.decoded === payloadTextsD1[index]));
  check("scenario d halted epoch blocks flush and new writes after reload", reloadD1.flushResult.skippedReason === "halted" && reloadD1.flushResult.flushedCount === 0 && reloadD1.enqueueError !== null && reloadD1.sent === 0);

  const scopeD2 = {
    account: uuid(151),
    workspace: uuid(152),
    note: uuid(153),
    epoch,
  };
  const replicaD2 = uuid(251);
  const opD2 = [uuid(351), uuid(352)];
  const payloadTextsD2 = [
    "\ufeffRestore race one\r\n🧪\r\n",
    "\ufeffRestore race two\r\nCafe\u0301 별\r\n",
  ];
  const payloadBase64D2 = payloadTextsD2.map((text) =>
    Buffer.from(text, "utf8").toString("base64"),
  );
  const pageD2 = await openPage();
  const seededD2 = await pageD2.evaluate(
    async ({ scope, replicaId, opIds, payloadTexts }) => {
      const c = window.c2;
      const store = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const seeder = c.makeCoordinator("d2-seed", { scope, replicaId });
      for (let index = 0; index < payloadTexts.length; index++) {
        await seeder.enqueue({
          operationId: opIds[index],
          payload: c.encodeText(payloadTexts[index]),
        });
      }
      const record = await store.load();
      return {
        entries: record.entries.map((entry) => ({
          status: entry.status,
          operationId: entry.operation.operationId,
          clientSeq: entry.operation.clientSeq,
          payload: entry.operation.payload,
        })),
      };
    },
    { scope: scopeD2, replicaId: replicaD2, opIds: opD2, payloadTexts: payloadTextsD2 },
  );
  check("scenario d restore seed is durable in real IndexedDB", seededD2.entries.length === 2 && seededD2.entries.every((entry, index) => entry.status === "pending" && entry.operationId === opD2[index] && entry.clientSeq === index + 1 && entry.payload === payloadBase64D2[index]));

  await pageD2.reload();
  await pageD2.waitForFunction(() => window.c2?.ready === true);
  const racePreparedD2 = await pageD2.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const baseStorage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      let releaseLoad;
      const loadGate = new Promise((resolveLoad) => {
        releaseLoad = resolveLoad;
      });
      let markPaused;
      const paused = new Promise((resolvePaused) => {
        markPaused = resolvePaused;
      });
      let delayed = false;
      const wrappedStorage = {
        async load() {
          const record = await baseStorage.load();
          if (!delayed) {
            delayed = true;
            markPaused();
            await loadGate;
          }
          return record;
        },
        save: (record) => baseStorage.save(record),
        purgeAccount: () => baseStorage.purgeAccount(),
        purgeReplica: () => baseStorage.purgeReplica(),
      };
      const coordinator = c.makeCoordinator("d2-race", {
        scope,
        replicaId,
        storage: wrappedStorage,
      });
      c.state.d2 = {
        baseStorage,
        coordinator,
        restorePromise: coordinator.restore(),
        releaseLoad,
      };
      await paused;
      return { paused: true };
    },
    { scope: scopeD2, replicaId: replicaD2 },
  );
  check("scenario d restore race pauses after real IndexedDB read", racePreparedD2.paused === true);
  const duringRestoreD2 = await pageD2.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const { baseStorage, coordinator, restorePromise, releaseLoad } = c.state.d2;
      const epochPromise = coordinator.handleEpochChanged(
        "Epoch rotated during restore",
        20,
      );
      releaseLoad();
      const restored = await restorePromise;
      const epochState = await epochPromise;
      const persisted = await baseStorage.load();
      const exported = await coordinator.exportRejectedOperations(async () => true);
      return {
        restored,
        epochState,
        persisted: {
          haltedReason: persisted.haltedReason,
          canonicalRevision: persisted.committedRevision,
          entries: persisted.entries.map((entry) => ({
            status: entry.status,
            rejectionCode: entry.rejectionCode,
            operationId: entry.operation.operationId,
            payload: entry.operation.payload,
          })),
        },
        exported: exported.map((record) => ({
          operationId: record.operation.operationId,
          payload: record.operation.payload,
          decoded: c.decodeText(record.operation.payload),
        })),
        sent: c.logs["d2-race"].length,
      };
    },
    { scope: scopeD2, replicaId: replicaD2 },
  );
  check("scenario d epoch change during restore preserves loaded durable ops as rejected", duringRestoreD2.restored.state === "failed" && duringRestoreD2.restored.halted && duringRestoreD2.restored.lastFailureCode === "epoch_changed" && duringRestoreD2.restored.rejectedOperations.length === 2 && duringRestoreD2.persisted.entries.length === 2 && duringRestoreD2.persisted.entries.every((entry, index) => entry.status === "rejected" && entry.rejectionCode === "epoch_changed" && entry.operationId === opD2[index] && entry.payload === payloadBase64D2[index]));
  check("scenario d restore-race real IndexedDB retains canonical revision and exact bytes", duringRestoreD2.persisted.haltedReason === "epoch_changed" && duringRestoreD2.persisted.canonicalRevision >= 20 && duringRestoreD2.exported.length === 2 && duringRestoreD2.exported.every((record, index) => record.operationId === opD2[index] && record.payload === payloadBase64D2[index] && record.decoded === payloadTextsD2[index]) && duringRestoreD2.sent === 0);

  await pageD2.reload();
  await pageD2.waitForFunction(() => window.c2?.ready === true);
  const reloadD2 = await pageD2.evaluate(
    async ({ scope, replicaId }) => {
      const c = window.c2;
      const coordinator = c.makeCoordinator("d2-reload", { scope, replicaId });
      const restored = await coordinator.restore();
      const exported = await coordinator.exportRejectedOperations(async () => true);
      const storage = new c.IndexedDbOutboxStorage(scope, replicaId, c.makeAuth());
      const persisted = await storage.load();
      const flushResult = await coordinator.flush();
      return {
        restored,
        exported: exported.map((record) => ({
          operationId: record.operation.operationId,
          payload: record.operation.payload,
          decoded: c.decodeText(record.operation.payload),
        })),
        persistedEntries: persisted.entries.length,
        flushResult,
        sent: c.logs["d2-reload"].length,
      };
    },
    { scope: scopeD2, replicaId: replicaD2 },
  );
  check("scenario d restore-race rejected ops survive full reload and remain recoverable", reloadD2.restored.state === "failed" && reloadD2.restored.halted && reloadD2.restored.rejectedOperations.length === 2 && reloadD2.persistedEntries === 2 && reloadD2.exported.length === 2 && reloadD2.exported.every((record, index) => record.operationId === opD2[index] && record.payload === payloadBase64D2[index] && record.decoded === payloadTextsD2[index]));
  check("scenario d restore-race halted state blocks sends after reload", reloadD2.flushResult.skippedReason === "halted" && reloadD2.flushResult.flushedCount === 0 && reloadD2.sent === 0);
  recordScenario("d-epoch-invalidation-real-indexeddb", beforeD);

  // (e) Default-OFF flags and viewer/awareness guards in the real browser.
  const beforeE = checks;
  const scopeE = {
    account: uuid(161),
    workspace: uuid(162),
    note: uuid(163),
    epoch,
  };
  const scopeEV = {
    account: uuid(171),
    workspace: uuid(172),
    note: uuid(173),
    epoch,
  };
  const pageE = await openPage();
  const guardChecks = await pageE.evaluate(
    async ({ scope, scopeV }) => {
      const c = window.c2;
      const replicaOff = "00000000-0000-4000-8000-000000000261";
      const replicaEditor = "00000000-0000-4000-8000-000000000262";
      const replicaViewer = "00000000-0000-4000-8000-000000000263";
      const opOff = "00000000-0000-4000-8000-000000000361";
      const opEditor = "00000000-0000-4000-8000-000000000362";
      const opViewer = "00000000-0000-4000-8000-000000000363";
      const defaultGuard = c.createCollaborationFeatureGuard();
      const awarenessGuard = c.createCollaborationFeatureGuard({
        offlineOutboxEnabled: true,
        multiTabLeaseEnabled: true,
        awarenessEnabled: true,
      });
      const stringAwarenessGuard = c.createCollaborationFeatureGuard({
        awarenessEnabled: "true",
      });
      const offCoordinator = c.makeCoordinator("e-off", {
        scope,
        replicaId: replicaOff,
        flags: {},
      });
      let offEnqueueError = null;
      try {
        await offCoordinator.enqueue({
          operationId: opOff,
          payload: c.encodeText("default off write"),
        });
      } catch (error) {
        offEnqueueError = error.message;
      }
      let offRestoreError = null;
      try {
        await offCoordinator.restore();
      } catch (error) {
        offRestoreError = error.message;
      }
      const offFlush = await offCoordinator.flush();
      let offAwarenessError = null;
      try {
        offCoordinator.publishAwareness();
      } catch (error) {
        offAwarenessError = error.message;
      }
      const offStorage = new c.IndexedDbOutboxStorage(scope, replicaOff, c.makeAuth());
      const offRecord = await offStorage.load();

      const editorCoordinator = c.makeCoordinator("e-editor", {
        scope: scopeV,
        replicaId: replicaEditor,
        flags: {
          offlineOutboxEnabled: true,
          multiTabLeaseEnabled: true,
          awarenessEnabled: true,
        },
      });
      await editorCoordinator.enqueue({
        operationId: opEditor,
        payload: c.encodeText("\ufeffeditor payload\r\n별"),
      });
      const viewerCoordinator = c.makeCoordinator("e-viewer", {
        scope: scopeV,
        replicaId: replicaEditor,
        role: "viewer",
        writable: true,
        flags: {
          offlineOutboxEnabled: true,
          multiTabLeaseEnabled: true,
          awarenessEnabled: true,
        },
      });
      const awarenessCoordinator = c.makeCoordinator("e-awareness-enabled", {
        scope: scopeV,
        replicaId: "00000000-0000-4000-8000-000000000264",
        guard: awarenessGuard,
      });
      let enabledAwarenessError = null;
      try {
        awarenessCoordinator.publishAwareness();
      } catch (error) {
        enabledAwarenessError = error.message;
      }
      const viewerRestored = await viewerCoordinator.restore();
      let viewerEnqueueError = null;
      try {
        await viewerCoordinator.enqueue({
          operationId: opViewer,
          payload: c.encodeText("viewer write"),
        });
      } catch (error) {
        viewerEnqueueError = error.message;
      }
      const viewerFlush = await viewerCoordinator.flush();
      let viewerAwarenessError = null;
      try {
        viewerCoordinator.publishAwareness();
      } catch (error) {
        viewerAwarenessError = error.message;
      }
      let editorAwarenessError = null;
      try {
        editorCoordinator.publishAwareness();
      } catch (error) {
        editorAwarenessError = error.message;
      }
      const viewerStorage = new c.IndexedDbOutboxStorage(
        scopeV,
        replicaEditor,
        c.makeAuth(),
      );
      const viewerRecord = await viewerStorage.load();
      return {
        flags: c.DEFAULT_COLLABORATION_FLAGS,
        defaultGuardFlags: defaultGuard.flags,
        awarenessGuardFlags: awarenessGuard.flags,
        stringAwarenessFlagEnabled: stringAwarenessGuard.flags.awarenessEnabled,
        canPublishOwner: defaultGuard.canPublishAwareness({ role: "owner", writable: true }),
        canPublishViewer: defaultGuard.canPublishAwareness({ role: "viewer", writable: true }),
        canPublishEnabledOwner: awarenessGuard.canPublishAwareness({
          role: "owner",
          writable: true,
        }),
        canPublishEnabledEditor: awarenessGuard.canPublishAwareness({
          role: "editor",
          writable: true,
        }),
        canPublishEnabledViewer: awarenessGuard.canPublishAwareness({
          role: "viewer",
          writable: true,
        }),
        canPublishOmittedWritable: awarenessGuard.canPublishAwareness({ role: "owner" }),
        enabledAwarenessError,
        offState: offCoordinator.state,
        offEnqueueError,
        offRestoreError,
        offFlush,
        offAwarenessError,
        offRecord,
        offSent: c.logs["e-off"].length,
        viewerRestored,
        viewerEnqueueError,
        viewerFlush,
        viewerAwarenessError,
        editorAwarenessError,
        viewerRecordEntries: viewerRecord.entries.length,
        viewerRecordStatus: viewerRecord.entries[0]?.status,
        viewerSent: c.logs["e-viewer"].length,
        editorStateAwareness: editorCoordinator.state.awareness,
        viewerStateAwareness: viewerCoordinator.state.awareness,
      };
    },
    { scope: scopeE, scopeV: scopeEV },
  );
  check("scenario e all C2 collaboration flags remain default-OFF and awareness disabled", guardChecks.flags.offlineOutboxEnabled === false && guardChecks.flags.multiTabLeaseEnabled === false && guardChecks.flags.awarenessEnabled === false && guardChecks.defaultGuardFlags.offlineOutboxEnabled === false && guardChecks.defaultGuardFlags.multiTabLeaseEnabled === false && guardChecks.defaultGuardFlags.awarenessEnabled === false && guardChecks.offState.awareness === "disabled");
  check("scenario e awareness flag is strict boolean, default-OFF and viewer-denied while writable editors and owners are allowed", guardChecks.awarenessGuardFlags.awarenessEnabled === true && guardChecks.stringAwarenessFlagEnabled === false && guardChecks.canPublishOwner.allowed === false && guardChecks.canPublishOwner.code === "awareness_blocked" && guardChecks.canPublishViewer.allowed === false && guardChecks.canPublishViewer.code === "awareness_blocked" && guardChecks.canPublishEnabledOwner.allowed === true && guardChecks.canPublishEnabledEditor.allowed === true && guardChecks.canPublishEnabledViewer.allowed === false && guardChecks.canPublishEnabledViewer.code === "awareness_blocked" && guardChecks.canPublishOmittedWritable.allowed === false && guardChecks.canPublishOmittedWritable.code === "write_forbidden");
  check("scenario e default-OFF coordinator blocks writes, restore and flush with zero sends", /feature_disabled/.test(guardChecks.offEnqueueError || "") && /disabled by default/.test(guardChecks.offRestoreError || "") && guardChecks.offFlush.skippedReason === "feature_disabled" && guardChecks.offFlush.flushedCount === 0 && guardChecks.offSent === 0 && guardChecks.offRecord === null);
  check("scenario e coordinator awareness publish always throws awareness_blocked including with the flag enabled", /awareness_blocked/.test(guardChecks.offAwarenessError || "") && /awareness_blocked/.test(guardChecks.viewerAwarenessError || "") && /awareness_blocked/.test(guardChecks.editorAwarenessError || "") && /awareness_blocked/.test(guardChecks.enabledAwarenessError || ""));
  check("scenario e viewer cannot enqueue writes, flush pending bytes or publish presence", guardChecks.viewerRestored.writable === false && guardChecks.viewerRestored.awareness === "disabled" && /read_only_viewer/.test(guardChecks.viewerEnqueueError || "") && guardChecks.viewerFlush.skippedReason === "not_writable" && guardChecks.viewerFlush.flushedCount === 0 && guardChecks.viewerSent === 0 && guardChecks.editorStateAwareness === "disabled" && guardChecks.viewerStateAwareness === "disabled");
  check("scenario e viewer denied write leaves durable editor queue intact in real IndexedDB", guardChecks.viewerRecordEntries === 1 && guardChecks.viewerRecordStatus === "pending");
  recordScenario("e-default-off-viewer-awareness", beforeE);

  check("real browser run produced zero page errors", pageErrors.length === 0);
  console.log(
    JSON.stringify({
      checks,
      scenarioCounts,
      pass: true,
      environment,
      transport: "synthetic fixture acknowledgements",
      acceptance: "real Chromium IndexedDB/Web Locks/BroadcastChannel only; not live WSS or full-stack",
    }),
  );
} catch (error) {
  failure = error;
  throw error;
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (server?.listening) {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
  if (failure && pageErrors.length > 0) {
    console.error("Page errors:", pageErrors);
  }
}
