/** Real Chromium source-transaction and lifecycle-fence verification for C2 #25.
 * Bundles the real collaboration source, block-transaction, codec and lifecycle
 * modules into a temporary scratch directory served over loopback HTTP, then
 * drives real headless Chromium pages. Synthetic bytes and fixture handles only:
 * this is not live WSS/backend, identity, persistence or full-stack acceptance.
 * Run with:
 *   GRAPHSTEAD_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
 *     node tests/collaboration-source-browser.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../frontend/node_modules/esbuild/lib/main.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratchPrefix = "graphstead-c2-source-browser-";
const scratchDirs = () =>
  readdirSync(tmpdir())
    .filter((name) => name.startsWith(scratchPrefix))
    .sort();
const baselineScratchDirs = scratchDirs();
let scratch;
let server;
let origin;

const fixtureSource = `
import {
  SourceReplica,
  SourceSlice,
  orderedSourceEdits,
  scalarBoundary,
  scalarText,
  sourceDelta,
} from './frontend/adapters/web/collaboration-source.ts';
import { AnchoredSourceTransaction } from './frontend/adapters/web/collaboration-block-transactions.ts';
import { decodeBytes, encodeBytes, identifier } from './frontend/adapters/web/collaboration-codec.ts';
import { CollaborationLifecycle } from './frontend/application/collaboration-lifecycle.ts';
import * as Y from 'yjs';

function encodeText(text) {
  return new TextEncoder().encode(text);
}

function decodeText(encoded) {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(decodeBytes(encoded, 384 * 1024));
}

function seed(body, title = 'Synthetic') {
  const doc = new Y.Doc({ gc: false });
  doc.getText('body').insert(0, body);
  if (title) doc.getText('title').insert(0, title);
  return Y.encodeStateAsUpdate(doc);
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

window.c2 = {
  ready: true,
  Y,
  SourceReplica,
  SourceSlice,
  AnchoredSourceTransaction,
  CollaborationLifecycle,
  encodeBytes,
  decodeBytes,
  identifier,
  orderedSourceEdits,
  scalarBoundary,
  scalarText,
  sourceDelta,
  encodeText,
  decodeText,
  seed,
  sha256Hex,
  sameBytes,
  state: {},
};
`;

let browser;
let environment;
const contexts = [];
const pages = [];
const pageErrors = [];
let checks = 0;
let fixedHeadChecks = 0;
const scenarioCounts = {};
const expectedScenarioCounts = {
  "a-lossless-markdown-slice": 12,
  "b-peer-preserving-undo-isolation": 13,
  "c-async-lifecycle-fences": 12,
  "d-two-context-convergence": 8,
  "e-fresh-state-and-missing-playwright": 4,
};
const expectedFixedChecks = 7;
const expectedTotalChecks = 56;
const check = (label, condition) => {
  assert.ok(condition, label);
  checks++;
  console.log(`PASS ${label}`);
};
const recordScenario = (name, before) => {
  scenarioCounts[name] = checks - before;
};
const nodeHash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const openPage = async (targetContext) => {
  const page = await targetContext.newPage();
  pages.push(page);
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.c2?.ready === true);
  return page;
};

let failure;
try {
  scratch = await mkdtemp(join(tmpdir(), scratchPrefix));
  await build({
    stdin: {
      contents: fixtureSource,
      loader: "ts",
      resolveDir: root,
      sourcefile: "collaboration-source-browser-fixture.ts",
    },
    nodePaths: [resolve(root, "frontend/node_modules")],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: ["chrome120"],
    outfile: join(scratch, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  await writeFile(
    join(scratch, "index.html"),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>C2 source real browser fixture</title></head><body><p id="status">Synthetic C2 source browser fixture</p><script type="module" src="/fixture.js"></script></body></html>`,
  );
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file = pathname === "/" ? "index.html" : pathname === "/fixture.js" ? "fixture.js" : null;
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
  const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
  if (process.env.GRAPHSTEAD_SOURCE_BROWSER_PROBE === "1")
    throw new Error("Unexpected Playwright import success during missing-module probe");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.GRAPHSTEAD_CHROMIUM ? { executablePath: process.env.GRAPHSTEAD_CHROMIUM } : {}),
  });
  const context = await browser.newContext();
  contexts.push(context);
  const first = await openPage(context);
  environment = await first.evaluate(async () => {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode("loopback")),
    );
    return {
      secureContext: window.isSecureContext,
      textEncoder: typeof TextEncoder,
      textDecoder: typeof TextDecoder,
      subtle: typeof crypto.subtle?.digest,
      atob: typeof atob,
      btoa: typeof btoa,
      digestLength: digest.length,
      protocol: location.protocol,
      hostname: location.hostname,
      userAgent: navigator.userAgent,
    };
  });
  check(
    "real browser runs on secure loopback HTTP origin",
    origin.startsWith("http://127.0.0.1:") &&
      environment.secureContext &&
      environment.protocol === "http:" &&
      environment.hostname === "127.0.0.1",
  );
  check(
    "real browser exposes TextEncoder and TextDecoder",
    environment.textEncoder === "function" && environment.textDecoder === "function",
  );
  check(
    "real browser exposes Web Crypto SHA-256",
    environment.subtle === "function" && environment.digestLength === 32,
  );
  check(
    "real browser exposes base64 codecs",
    environment.atob === "function" && environment.btoa === "function",
  );
  fixedHeadChecks = checks;

  // (a) Lossless Markdown slice fidelity in real Chromium.
  const beforeA = checks;
  const losslessPrefix =
    "\ufeff---\r\nlabel: Cafe\u0301\r\nkorean: 별★\r\ntags: [ikigai, 협업]\r\n---\r\n\r\n";
  const losslessTarget = "Alpha 👩‍💻 Cafe\u0301";
  const losslessReplacement = "Beta 👨‍💻 Cafe\u0301!";
  const losslessSuffix =
    '\r\n\r\n# 제목 中文\r\n\r\n[[id:synthetic|위키링크]]\r\n<Component prop="별" />\r\n<callout>\r\nunsupported block\r\n</callout>\r\n\r\nTail mixed\nline\rend';
  const losslessInitial = losslessPrefix + losslessTarget + losslessSuffix;
  const lossless = await first.evaluate(
    async ({ initial, title, target, replacement }) => {
      const c = window.c2;
      const initialBytes = c.encodeText(initial);
      const initialHash = await c.sha256Hex(initialBytes);
      const encoded = c.encodeBytes(initialBytes);
      const decodedBytes = c.decodeBytes(encoded, 384 * 1024);
      const decodedText = c.decodeText(encoded);
      const decodedHash = await c.sha256Hex(decodedBytes);
      const replica = new c.SourceReplica();
      replica.merge(c.seed(initial, title));
      const merged = replica.body.toString();
      const initialTitle = replica.title.toString();
      const from = initial.indexOf(target);
      const to = from + target.length;
      const origins = [];
      let updates = 0;
      replica.doc.on("update", (_update, origin) => {
        updates++;
        origins.push(origin);
      });
      const stateBeforeEdit = c.Y.encodeStateVector(replica.doc);
      const plan = new c.AnchoredSourceTransaction(
        replica,
        [{ from, to, insert: replacement }],
        [{ from, to }],
      );
      const applied = plan.apply();
      const afterEdit = replica.body.toString();
      const afterBytes = c.encodeText(afterEdit);
      const afterHash = await c.sha256Hex(afterBytes);
      const delta = c.sourceDelta(initial, afterEdit);
      const afterUndoStack = replica.undo.undoStack.length;
      const updatesAfterEdit = updates;
      const localOriginOnly = origins.length === 1 && origins[0] === replica.localOrigin;
      const diff = c.Y.encodeStateAsUpdate(replica.doc, stateBeforeEdit);
      const diffDecoded = c.Y.decodeUpdate(diff);
      const diffInsertedLength = diffDecoded.structs.reduce(
        (sum, struct) => sum + (struct.content ? struct.content.getLength() : 0),
        0,
      );
      const reused = plan.apply();
      replica.undo.undo();
      const afterUndo = replica.body.toString();
      const afterUndoHash = await c.sha256Hex(c.encodeText(afterUndo));
      replica.undo.redo();
      const afterRedo = replica.body.toString();
      const afterRedoHash = await c.sha256Hex(c.encodeText(afterRedo));
      replica.undo.undo();
      const afterSecondUndo = replica.body.toString();
      const fresh = new c.SourceReplica();
      fresh.merge(c.decodeBytes(c.encodeBytes(c.Y.encodeStateAsUpdate(replica.doc)), 384 * 1024));
      const freshAfterSecondUndo = fresh.body.toString();
      const freshTitle = fresh.title.toString();
      fresh.destroy();
      replica.destroy();
      return {
        initialBytesLength: initialBytes.length,
        initialHash,
        encoded,
        decodedText,
        decodedBytesEqual: c.sameBytes(initialBytes, decodedBytes),
        decodedHash,
        merged,
        initialTitle,
        from,
        to,
        applied,
        afterEdit,
        delta,
        afterBytesLength: afterBytes.length,
        afterHash,
        updates: updatesAfterEdit,
        localOriginOnly,
        afterUndoStack,
        diffInsertedLength,
        reused,
        afterUndo,
        afterUndoHash,
        afterRedo,
        afterRedoHash,
        afterSecondUndo,
        freshAfterSecondUndo,
        freshTitle,
      };
    },
    {
      initial: losslessInitial,
      title: "제목 별",
      target: losslessTarget,
      replacement: losslessReplacement,
    },
  );
  const expectedEdited =
    losslessInitial.slice(0, lossless.from) +
    losslessReplacement +
    losslessInitial.slice(lossless.to);
  check(
    "scenario a codec preserves exact UTF-8 bytes, BOM and combining Unicode",
    lossless.decodedText === losslessInitial &&
      lossless.decodedBytesEqual &&
      lossless.decodedHash === lossless.initialHash &&
      lossless.initialHash === nodeHash(losslessInitial) &&
      lossless.initialBytesLength === Buffer.byteLength(losslessInitial, "utf8") &&
      lossless.encoded.length > 0,
  );
  check(
    "scenario a seeded lossless source and title survive merge exactly",
    lossless.merged === losslessInitial && lossless.initialTitle === "제목 별",
  );
  check(
    "scenario a anchored slice edit matches exact expected source and browser bytes",
    lossless.applied &&
      lossless.afterEdit === expectedEdited &&
      lossless.afterHash === nodeHash(expectedEdited) &&
      lossless.afterBytesLength === Buffer.byteLength(expectedEdited, "utf8"),
  );
  check(
    "scenario a edit preserves BOM frontmatter CRLF Unicode wiki and unsupported neighbors",
    lossless.afterEdit.startsWith(losslessPrefix) &&
      lossless.afterEdit.endsWith(losslessSuffix) &&
      JSON.stringify(lossless.delta) ===
        JSON.stringify({
          from: lossless.from,
          to: lossless.to,
          insert: losslessReplacement,
        }),
  );
  check(
    "scenario a edit is one local-origin slice update rather than whole-note overwrite",
    lossless.updates === 1 &&
      lossless.localOriginOnly &&
      lossless.afterUndoStack === 1 &&
      lossless.diffInsertedLength === losslessReplacement.length &&
      lossless.diffInsertedLength < losslessInitial.length,
  );
  check(
    "scenario a plan is single-use and undo restores exact initial bytes and hash",
    lossless.reused === false &&
      lossless.afterUndo === losslessInitial &&
      lossless.afterUndoHash === lossless.initialHash,
  );
  check(
    "scenario a redo restores exact edited bytes and second undo restores initial again",
    lossless.afterRedo === expectedEdited &&
      lossless.afterRedoHash === nodeHash(expectedEdited) &&
      lossless.afterSecondUndo === losslessInitial,
  );
  check(
    "scenario a encoded update roundtrip into fresh replica preserves exact restored source and title",
    lossless.freshAfterSecondUndo === losslessInitial && lossless.freshTitle === "제목 별",
  );

  const sliceChecks = await first.evaluate(
    async ({ initial, title }) => {
      const c = window.c2;
      const wiki = "[[id:synthetic|위키링크]]";
      const prefix = "Prefix 별\r\n";
      const replacementWiki = "[[id:synthetic|새 링크]]";
      const wikiFrom = initial.indexOf(wiki);
      const wikiTo = wikiFrom + wiki.length;
      const initialUpdate = c.seed(initial, title);
      const replica = new c.SourceReplica();
      replica.merge(initialUpdate);
      const slice = new c.SourceSlice(replica, wikiFrom, wikiTo);
      const peer = new c.SourceReplica();
      peer.merge(initialUpdate);
      peer.edit({ from: 0, to: 0, insert: prefix });
      replica.merge(c.decodeBytes(c.encodeBytes(c.Y.encodeStateAsUpdate(peer.doc)), 384 * 1024));
      const rangeBefore = slice.range();
      const applied = slice.apply(wiki, {
        from: 0,
        to: wiki.length,
        insert: replacementWiki,
      });
      const afterSlice = replica.body.toString();
      const expectedAfterSlice =
        prefix + initial.slice(0, wikiFrom) + replacementWiki + initial.slice(wikiTo);
      replica.undo.undo();
      const afterUndo = replica.body.toString();
      const expectedAfterUndo = prefix + initial;
      const shiftedFrom = prefix.length + wikiFrom;
      const shiftedTo = shiftedFrom + wiki.length;
      const staleSlice = new c.SourceSlice(replica, shiftedFrom, shiftedTo);
      const peer2 = new c.SourceReplica();
      peer2.merge(c.Y.encodeStateAsUpdate(replica.doc));
      peer2.edit({ from: shiftedFrom + 10, to: shiftedFrom + 11, insert: "X" });
      replica.merge(c.decodeBytes(c.encodeBytes(c.Y.encodeStateAsUpdate(peer2.doc)), 384 * 1024));
      const beforeConflict = replica.body.toString();
      const conflictApplied = staleSlice.apply(wiki, {
        from: 0,
        to: wiki.length,
        insert: "WRONG",
      });
      const afterConflict = replica.body.toString();
      const conflictUndoStack = replica.undo.undoStack.length;
      peer.destroy();
      peer2.destroy();
      replica.destroy();
      return {
        rangeBefore,
        expectedFrom: prefix.length + wikiFrom,
        expectedTo: prefix.length + wikiTo,
        wiki,
        applied,
        afterSlice,
        expectedAfterSlice,
        afterUndo,
        expectedAfterUndo,
        beforeConflict,
        conflictApplied,
        afterConflict,
        conflictUndoStack,
      };
    },
    { initial: losslessInitial, title: "제목 별" },
  );
  check(
    "scenario a anchored SourceSlice follows remote prefix and retains exact wiki text",
    sliceChecks.rangeBefore?.from === sliceChecks.expectedFrom &&
      sliceChecks.rangeBefore?.to === sliceChecks.expectedTo &&
      sliceChecks.rangeBefore?.text === sliceChecks.wiki,
  );
  check(
    "scenario a SourceSlice replacement preserves exact remote prefix and lossless neighbors",
    sliceChecks.applied && sliceChecks.afterSlice === sliceChecks.expectedAfterSlice,
  );
  check(
    "scenario a SourceSlice undo restores remote source exactly without clearing peer prefix",
    sliceChecks.afterUndo === sliceChecks.expectedAfterUndo,
  );
  check(
    "scenario a stale SourceSlice expected text rejects conflict with zero mutation or undo pollution",
    sliceChecks.conflictApplied === false &&
      sliceChecks.afterConflict === sliceChecks.beforeConflict &&
      sliceChecks.conflictUndoStack === 0,
  );
  recordScenario("a-lossless-markdown-slice", beforeA);

  // (b) Peer-preserving and undo-isolated transactions.
  const beforeB = checks;
  const peerUndoResults = await first.evaluate(async () => {
    const c = window.c2;
    const initial = "read | target";
    const initialUpdate = c.seed(initial);
    const reentrantPeerMerge = (replica, update) => {
      const merge = () => {
        replica.doc.off("beforeTransaction", merge);
        replica.merge(update);
      };
      replica.doc.on("beforeTransaction", merge);
    };
    const results = [];
    for (const undone of [false, true]) {
      const a = new c.SourceReplica();
      const b = new c.SourceReplica();
      a.merge(initialUpdate);
      b.merge(initialUpdate);
      a.edit({ from: 13, to: 13, insert: "!" });
      if (undone) a.undo.undo();
      const item = (undone ? a.undo.redoStack : a.undo.undoStack)[0];
      const plan = new c.AnchoredSourceTransaction(
        a,
        [{ from: 7, to: 13, insert: "TARGET" }],
        [{ from: 0, to: 4 }],
      );
      b.edit({ from: 0, to: 4, insert: "READ" });
      const origins = [];
      a.doc.on("update", (_update, origin) => origins.push(origin));
      reentrantPeerMerge(a, c.Y.encodeStateAsUpdate(b.doc));
      const applied = plan.apply();
      const bodyAfter = a.body.toString();
      const liveStack = undone ? a.undo.redoStack : a.undo.undoStack;
      const stackLength = liveStack.length;
      const sameItem = liveStack[0] === item;
      const originsRemoteOnly =
        origins.length > 0 && origins.every((origin) => origin === a.remoteOrigin);
      let historyOutcome;
      if (undone) {
        a.undo.redo();
        historyOutcome = a.body.toString();
        a.undo.undo();
      } else {
        a.undo.undo();
        historyOutcome = a.body.toString();
        a.undo.redo();
      }
      const finalBody = a.body.toString();
      results.push({
        undone,
        applied,
        bodyAfter,
        stackLength,
        sameItem,
        originsRemoteOnly,
        historyOutcome,
        finalBody,
      });
      a.destroy();
      b.destroy();
    }
    return results;
  });
  for (const result of peerUndoResults) {
    const history = result.undone ? "redo" : "undo";
    check(
      `scenario b rejected admission with reentrant peer ${history} preserves peer update and local undo item`,
      result.applied === false &&
        result.bodyAfter === (result.undone ? "READ | target" : "READ | target!") &&
        result.stackLength === 1 &&
        result.sameItem &&
        result.originsRemoteOnly,
    );
    check(
      `scenario b rejected admission with reentrant peer ${history} consolidates retained history with peer change`,
      result.undone
        ? result.historyOutcome === "READ | target!" && result.finalBody === "READ | target"
        : result.historyOutcome === "READ | target" && result.finalBody === "READ | target!",
    );
  }

  const taintResults = await first.evaluate(async () => {
    const c = window.c2;
    const initial = "read | target";
    const initialUpdate = c.seed(initial);
    const reentrantPeerMerge = (replica, update) => {
      const merge = () => {
        replica.doc.off("beforeTransaction", merge);
        replica.merge(update);
      };
      replica.doc.on("beforeTransaction", merge);
    };
    const loopResults = [];
    for (const kind of ["title", "net-identical"]) {
      const a = new c.SourceReplica();
      const b = new c.SourceReplica();
      a.merge(initialUpdate);
      b.merge(initialUpdate);
      const plan = new c.AnchoredSourceTransaction(a, [{ from: 7, to: 13, insert: "TARGET" }]);
      if (kind === "title") {
        b.edit({ from: 0, to: 9, insert: "Peer title" }, "title");
      } else {
        b.edit({ from: 0, to: 4, insert: "READ" });
        b.edit({ from: 0, to: 4, insert: "read" });
      }
      const origins = [];
      a.doc.on("update", (_update, origin) => origins.push(origin));
      reentrantPeerMerge(a, c.Y.encodeStateAsUpdate(b.doc));
      const applied = plan.apply();
      const body = a.body.toString();
      const title = a.title.toString();
      const undoAfterReject = a.undo.undoStack.length;
      const originRemoteOnly =
        origins.length > 0 && origins.every((origin) => origin === a.remoteOrigin);
      const fresh = new c.AnchoredSourceTransaction(a, [{ from: 7, to: 13, insert: "TARGET" }]);
      const freshApplied = fresh.apply();
      const freshBody = a.body.toString();
      const freshUndo = a.undo.undoStack.length;
      const freshOriginsLocal = origins.filter((origin) => origin === a.localOrigin).length;
      a.undo.undo();
      const undoneBody = a.body.toString();
      const undoneTitle = a.title.toString();
      loopResults.push({
        kind,
        applied,
        body,
        title,
        undoAfterReject,
        originRemoteOnly,
        freshApplied,
        freshBody,
        freshUndo,
        freshOriginsLocal,
        undoneBody,
        undoneTitle,
      });
      a.destroy();
      b.destroy();
    }

    const host = new c.SourceReplica();
    host.merge(initialUpdate);
    const hostApplied = [];
    for (const origin of [host.remoteOrigin, host.localOrigin, {}]) {
      host.doc.transact(() => {
        hostApplied.push(host.editBatch([{ from: 7, to: 13, insert: "TARGET" }]));
      }, origin);
    }
    const hostBody = host.body.toString();
    const hostUndo = host.undo.undoStack.length;
    const hostOrigins = [];
    host.doc.on("update", (_update, origin) => hostOrigins.push(origin));
    const standaloneApplied = host.editBatch([{ from: 7, to: 13, insert: "TARGET" }]);
    const standaloneBody = host.body.toString();
    const standaloneLocalOnly = hostOrigins.length === 1 && hostOrigins[0] === host.localOrigin;
    const standaloneUndo = host.undo.undoStack.length;
    host.destroy();

    const observerA = new c.SourceReplica();
    const observerB = new c.SourceReplica();
    observerA.merge(initialUpdate);
    observerB.merge(initialUpdate);
    observerB.edit({ from: 0, to: 4, insert: "READ" });
    const observerOriginsList = [];
    observerA.doc.on("update", (_update, origin) => observerOriginsList.push(origin));
    const mergeObserver = (transaction) => {
      if (transaction.origin !== observerA.localOrigin) return;
      observerA.doc.off("beforeObserverCalls", mergeObserver);
      observerA.merge(c.Y.encodeStateAsUpdate(observerB.doc));
    };
    observerA.doc.on("beforeObserverCalls", mergeObserver);
    const observerPlan = new c.AnchoredSourceTransaction(observerA, [
      { from: 7, to: 13, insert: "TARGET" },
    ]);
    const observerApplied = observerPlan.apply();
    const observerBody = observerA.body.toString();
    const observerUndo = observerA.undo.undoStack.length;
    const observerOrigins = {
      local: observerOriginsList.filter((origin) => origin === observerA.localOrigin).length,
      remote: observerOriginsList.filter((origin) => origin === observerA.remoteOrigin).length,
    };
    observerA.undo.undo();
    const observerUndoBody = observerA.body.toString();
    observerA.undo.redo();
    const observerRedoBody = observerA.body.toString();
    observerA.destroy();
    observerB.destroy();

    const readA = new c.SourceReplica();
    const readB = new c.SourceReplica();
    readA.merge(initialUpdate);
    readB.merge(initialUpdate);
    readA.edit({ from: 13, to: 13, insert: "!" });
    const undoItem = readA.undo.undoStack[0];
    const readPlan = new c.AnchoredSourceTransaction(
      readA,
      [{ from: 7, to: 13, insert: "TARGET" }],
      [{ from: 0, to: 4 }],
    );
    readB.edit({ from: 0, to: 4, insert: "READ" });
    readA.merge(c.Y.encodeStateAsUpdate(readB.doc));
    let starts = 0;
    const startListener = () => starts++;
    readA.doc.on("beforeTransaction", startListener);
    const readApplied = readPlan.apply();
    readA.doc.off("beforeTransaction", startListener);
    const readUndoKept = readA.undo.undoStack.length === 1 && readA.undo.undoStack[0] === undoItem;
    readA.undo.undo();
    const readUndoneBody = readA.body.toString();
    readA.undo.redo();
    const readRedoneBody = readA.body.toString();
    readA.destroy();
    readB.destroy();

    const changedA = new c.SourceReplica();
    const changedB = new c.SourceReplica();
    changedA.merge(initialUpdate);
    changedB.merge(initialUpdate);
    changedB.edit({ from: 0, to: 4, insert: "READ" });
    const changedOrigins = [];
    changedA.doc.on("update", (_update, origin) => changedOrigins.push(origin));
    const mutate = (transaction) => {
      changedA.doc.off("beforeTransaction", mutate);
      transaction.origin = changedA.localOrigin;
      changedA.merge(c.Y.encodeStateAsUpdate(changedB.doc));
    };
    changedA.doc.on("beforeTransaction", mutate);
    const changedApplied = changedA.editBatch([{ from: 7, to: 13, insert: "TARGET" }]);
    const changedOriginsRemoteOnly =
      changedOrigins.length > 0 &&
      changedOrigins.every((origin) => origin === changedA.remoteOrigin);
    const changedBody = changedA.body.toString();
    const changedUndo = changedA.undo.undoStack.length;
    changedA.undo.undo();
    const changedAfterUndo = changedA.body.toString();
    changedA.destroy();
    changedB.destroy();

    return {
      loopResults,
      hostApplied,
      hostBody,
      hostUndo,
      standaloneApplied,
      standaloneBody,
      standaloneLocalOnly,
      standaloneUndo,
      observerApplied,
      observerBody,
      observerUndo,
      observerOrigins,
      observerUndoBody,
      observerRedoBody,
      readApplied,
      starts,
      readUndoKept,
      readUndoneBody,
      readRedoneBody,
      changedApplied,
      changedOriginsRemoteOnly,
      changedBody,
      changedUndo,
      changedAfterUndo,
    };
  });
  for (const result of taintResults.loopResults) {
    check(
      `scenario b ${result.kind} peer update during admission is rejected without local undo promotion`,
      result.applied === false &&
        result.body === "read | target" &&
        result.undoAfterReject === 0 &&
        result.originRemoteOnly,
    );
    check(
      `scenario b ${result.kind} peer update remains visible and fresh plan commits later`,
      result.kind === "title"
        ? result.title === "Peer title" &&
            result.freshApplied &&
            result.freshBody === "read | TARGET" &&
            result.freshUndo === 1 &&
            result.freshOriginsLocal === 1 &&
            result.undoneBody === "read | target" &&
            result.undoneTitle === "Peer title"
        : result.title === "Synthetic" &&
            result.freshApplied &&
            result.freshBody === "read | TARGET" &&
            result.freshUndo === 1 &&
            result.freshOriginsLocal === 1 &&
            result.undoneBody === "read | target",
    );
  }
  check(
    "scenario b nested host-owned transactions never promote or mutate source",
    JSON.stringify(taintResults.hostApplied) === JSON.stringify([false, false, false]) &&
      taintResults.hostBody === "read | target" &&
      taintResults.hostUndo === 0,
  );
  check(
    "scenario b standalone batch remains locally tracked after host-owned declines",
    taintResults.standaloneApplied &&
      taintResults.standaloneBody === "read | TARGET" &&
      taintResults.standaloneLocalOnly &&
      taintResults.standaloneUndo === 1,
  );
  check(
    "scenario b valid batch and observer-phase peer merge retain separate origins and undo",
    taintResults.observerApplied &&
      taintResults.observerBody === "READ | TARGET" &&
      taintResults.observerUndo === 1 &&
      taintResults.observerOrigins.local === 1 &&
      taintResults.observerOrigins.remote === 1 &&
      taintResults.observerUndoBody === "READ | target" &&
      taintResults.observerRedoBody === "READ | TARGET",
  );
  check(
    "scenario b read-set failure before admission starts no transaction and keeps local undo",
    taintResults.readApplied === false &&
      taintResults.starts === 0 &&
      taintResults.readUndoKept &&
      taintResults.readUndoneBody === "READ | target" &&
      taintResults.readRedoneBody === "READ | target!",
  );
  check(
    "scenario b declined admission restores remote attribution even after listener origin mutation",
    taintResults.changedApplied === false &&
      taintResults.changedOriginsRemoteOnly &&
      taintResults.changedBody === "READ | target" &&
      taintResults.changedUndo === 0 &&
      taintResults.changedAfterUndo === "READ | target",
  );
  recordScenario("b-peer-preserving-undo-isolation", beforeB);

  // (c) Async lifecycle handoff fences across real microtask/macrotask ticks.
  const beforeC = checks;
  const lifecycleResults = await first.evaluate(async () => {
    const c = window.c2;
    const deferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    };
    const nextMacrotask = () => new Promise((resolveTick) => setTimeout(resolveTick, 0));
    const makeHandle = (id, options = {}) => ({
      id,
      source: options.source ?? `${id}-source`,
      closed: 0,
      invalidated: 0,
      close() {
        this.closed++;
      },
      invalidate() {
        this.invalidated++;
        this.source = "";
        return options.invalidate ? options.invalidate() : Promise.resolve();
      },
    });

    const stopPendingResults = [];
    for (const useMacrotask of [false, true]) {
      const views = [];
      const lifecycle = new c.CollaborationLifecycle((handle) =>
        views.push(handle ? handle.id : null),
      );
      const started = deferred();
      const ready = deferred();
      const purge = deferred();
      const handle = makeHandle("old-epoch", { invalidate: () => purge.promise });
      let cancelled = 0;
      let factoryCalls = 0;
      const pending = lifecycle.replace(() => {
        factoryCalls++;
        started.resolve();
        return {
          ready: ready.promise,
          cancel() {
            cancelled++;
          },
        };
      });
      await started.promise;
      await Promise.resolve();
      let stopSettled = false;
      const stop = lifecycle.stop().then(() => {
        stopSettled = true;
      });
      const currentAfterStop = lifecycle.current;
      const cancelAfterStop = cancelled;
      await Promise.resolve();
      await Promise.resolve();
      await nextMacrotask();
      const settledBeforeReady = stopSettled;
      if (useMacrotask) await nextMacrotask();
      ready.resolve(handle);
      await Promise.resolve();
      const redactedAtFirstContinuation = handle.source === "";
      if (useMacrotask) {
        await nextMacrotask();
      } else {
        await Promise.resolve();
        await Promise.resolve();
        await nextMacrotask();
      }
      const settledBeforePurge = stopSettled;
      purge.resolve();
      await stop;
      const outcome = await pending;
      const viewsAfterStop = views.slice();
      let secondReplaceCalls = 0;
      const second = await lifecycle.replace(() => {
        secondReplaceCalls++;
        return { ready: Promise.resolve(makeHandle("reused")), cancel() {} };
      });
      stopPendingResults.push({
        useMacrotask,
        settledBeforeReady,
        currentAfterStop,
        cancelAfterStop,
        settledBeforePurge,
        redactedAtFirstContinuation,
        outcome,
        viewsAfterStop,
        closed: handle.closed,
        invalidated: handle.invalidated,
        finalSource: handle.source,
        second,
        secondReplaceCalls,
        factoryCalls,
        finalCurrent: lifecycle.current,
      });
    }

    const supersededResults = [];
    for (const useMacrotask of [false, true]) {
      const views = [];
      const lifecycle = new c.CollaborationLifecycle((handle) =>
        views.push(handle ? handle.id : null),
      );
      const handleA = makeHandle("session-A");
      let cancelledA = 0;
      const firstOutcome = await lifecycle.replace(() => ({
        ready: Promise.resolve(handleA),
        cancel() {
          cancelledA++;
        },
      }));
      const startedB = deferred();
      const readyB = deferred();
      const handleB = makeHandle("epoch-B");
      const handleC = makeHandle("epoch-C");
      let cancelledB = 0;
      let cancelledC = 0;
      let factoryCCalls = 0;
      const second = lifecycle.replace(() => {
        startedB.resolve();
        return {
          ready: readyB.promise,
          cancel() {
            cancelledB++;
          },
        };
      });
      await startedB.promise;
      await Promise.resolve();
      const sourceAfterDetachA = handleA.source;
      const third = lifecycle.replace(() => {
        factoryCCalls++;
        return {
          ready: Promise.resolve(handleC),
          cancel() {
            cancelledC++;
          },
        };
      });
      const cancelAfterThirdSync = cancelledB;
      if (useMacrotask) {
        await nextMacrotask();
        readyB.resolve(handleB);
        await nextMacrotask();
      } else {
        readyB.resolve(handleB);
        await Promise.resolve();
        await Promise.resolve();
      }
      const [secondOutcome, thirdOutcome] = await Promise.all([second, third]);
      supersededResults.push({
        useMacrotask,
        firstOutcome,
        secondOutcome,
        thirdOutcome,
        views,
        sourceAfterDetachA,
        cancelAfterThirdSync,
        cancelledA,
        cancelledB,
        cancelledC,
        factoryCCalls,
        closedA: handleA.closed,
        invalidatedA: handleA.invalidated,
        closedB: handleB.closed,
        invalidatedB: handleB.invalidated,
        sourceB: handleB.source,
        currentC: lifecycle.current === handleC,
      });
    }

    const activeViews = [];
    const activeLifecycle = new c.CollaborationLifecycle((handle) =>
      activeViews.push(handle ? handle.id : null),
    );
    const activePurge = deferred();
    const activeHandle = makeHandle("active-epoch", { invalidate: () => activePurge.promise });
    const activePresented = await activeLifecycle.replace(() => ({
      ready: Promise.resolve(activeHandle),
      cancel() {},
    }));
    const sourceBeforeRevoke = activeHandle.source;
    let activeStopSettled = false;
    const activeStop = activeLifecycle.stop().then(() => {
      activeStopSettled = true;
    });
    const syncRevocation = {
      current: activeLifecycle.current,
      source: activeHandle.source,
      closed: activeHandle.closed,
      invalidated: activeHandle.invalidated,
      lastView: activeViews[activeViews.length - 1],
    };
    await Promise.resolve();
    await Promise.resolve();
    const settledWhilePurgePending = activeStopSettled;
    await nextMacrotask();
    const settledAfterMacrotask = activeStopSettled;
    activePurge.resolve();
    await activeStop;
    let activeReplaceCalls = 0;
    const activeLater = await activeLifecycle.replace(() => {
      activeReplaceCalls++;
      return { ready: Promise.resolve(makeHandle("nope")), cancel() {} };
    });

    const reentryViews = [];
    const reentryLifecycle = new c.CollaborationLifecycle((handle) =>
      reentryViews.push(handle ? handle.id : null),
    );
    const reentryStarted = deferred();
    const reentryReady = deferred();
    const reentryHandle = makeHandle("late-reentrant");
    let reentryCancelled = 0;
    let reentryStop;
    const reentryReplace = reentryLifecycle.replace(() => {
      reentryStop = reentryLifecycle.stop();
      reentryStarted.resolve();
      return {
        ready: reentryReady.promise,
        cancel() {
          reentryCancelled++;
        },
      };
    });
    await reentryStarted.promise;
    const afterFactory = {
      cancelled: reentryCancelled,
      stopDefined: Boolean(reentryStop),
      views: reentryViews.slice(),
      current: reentryLifecycle.current,
    };
    await nextMacrotask();
    reentryReady.resolve(reentryHandle);
    await Promise.resolve();
    await Promise.resolve();
    const [reentryOutcome, reentryStopOutcome] = await Promise.all([reentryReplace, reentryStop]);

    const failedLifecycle = new c.CollaborationLifecycle(() => {});
    const failedHandle = makeHandle("failing-purge", {
      invalidate: () => Promise.reject(new Error("purge failed")),
    });
    const failedPresented = await failedLifecycle.replace(() => ({
      ready: Promise.resolve(failedHandle),
      cancel() {},
    }));
    let failedStopMessage = null;
    try {
      await failedLifecycle.stop();
    } catch (error) {
      failedStopMessage = error.message;
    }
    let failedReplaceCalls = 0;
    const failedAfter = await failedLifecycle.replace(() => {
      failedReplaceCalls++;
      return { ready: Promise.resolve(makeHandle("never")), cancel() {} };
    });

    return {
      stopPendingResults,
      supersededResults,
      activePresented,
      sourceBeforeRevoke,
      syncRevocation,
      settledWhilePurgePending,
      settledAfterMacrotask,
      activeHandleFinal: {
        source: activeHandle.source,
        closed: activeHandle.closed,
        invalidated: activeHandle.invalidated,
      },
      activeLater,
      activeReplaceCalls,
      activeCurrent: activeLifecycle.current,
      activeViews,
      afterFactory,
      reentryOutcome,
      reentryStopResolved: reentryStopOutcome === undefined,
      reentryCancelled,
      reentryHandle: {
        closed: reentryHandle.closed,
        invalidated: reentryHandle.invalidated,
        source: reentryHandle.source,
      },
      reentryFinalSource: reentryHandle.source,
      reentryViews,
      reentryCurrent: reentryLifecycle.current,
      failedPresented,
      failedStopMessage,
      failedAfter,
      failedReplaceCalls,
      failedCurrent: failedLifecycle.current,
    };
  });
  for (const result of lifecycleResults.stopPendingResults) {
    const tick = result.useMacrotask ? "macrotask" : "microtask";
    check(
      `scenario c revocation across ${tick} tick halts pending activation without presentation`,
      result.currentAfterStop === null &&
        result.cancelAfterStop === 1 &&
        result.settledBeforeReady === false &&
        result.settledBeforePurge === false &&
        result.outcome === "stopped" &&
        result.factoryCalls === 1,
    );
    check(
      `scenario c stale ${tick} handle is redacted at first continuation before purge completes, quarantined and cleaned once`,
      result.redactedAtFirstContinuation &&
        JSON.stringify(result.viewsAfterStop) === JSON.stringify([null]) &&
        result.closed === 1 &&
        result.invalidated === 1 &&
        result.finalSource === "" &&
        result.finalCurrent === null &&
        result.second === "stopped" &&
        result.secondReplaceCalls === 0,
    );
  }
  for (const result of lifecycleResults.supersededResults) {
    const tick = result.useMacrotask ? "macrotask" : "microtask";
    check(
      `scenario c replacement fences stale ${tick} generation and never presents it`,
      result.firstOutcome === "presented" &&
        result.secondOutcome === "superseded" &&
        result.thirdOutcome === "presented" &&
        result.sourceAfterDetachA === "" &&
        result.cancelAfterThirdSync === 1 &&
        result.cancelledA === 0 &&
        result.cancelledC === 0 &&
        result.factoryCCalls === 1 &&
        result.currentC,
    );
    check(
      `scenario c stale ${tick} handle is closed, invalidated and absent from views`,
      !result.views.includes("epoch-B") &&
        result.views[result.views.length - 1] === "epoch-C" &&
        result.closedA === 1 &&
        result.invalidatedA === 1 &&
        result.closedB === 1 &&
        result.invalidatedB === 1 &&
        result.sourceB === "",
    );
  }
  check(
    "scenario c active revocation clears visible state and source synchronously before await",
    lifecycleResults.activePresented === "presented" &&
      lifecycleResults.sourceBeforeRevoke === "active-epoch-source" &&
      lifecycleResults.syncRevocation.current === null &&
      lifecycleResults.syncRevocation.source === "" &&
      lifecycleResults.syncRevocation.closed === 1 &&
      lifecycleResults.syncRevocation.invalidated === 1 &&
      lifecycleResults.syncRevocation.lastView === null,
  );
  check(
    "scenario c active revocation waits on async purge barrier and remains terminal",
    lifecycleResults.settledWhilePurgePending === false &&
      lifecycleResults.settledAfterMacrotask === false &&
      lifecycleResults.activeHandleFinal.source === "" &&
      lifecycleResults.activeHandleFinal.closed === 1 &&
      lifecycleResults.activeHandleFinal.invalidated === 1 &&
      lifecycleResults.activeLater === "stopped" &&
      lifecycleResults.activeReplaceCalls === 0 &&
      lifecycleResults.activeCurrent === null &&
      JSON.stringify(lifecycleResults.activeViews) === JSON.stringify(["active-epoch", null]),
  );
  check(
    "scenario c synchronous factory stop owns pending slot and cancels once before late handle cleanup",
    lifecycleResults.afterFactory.stopDefined &&
      lifecycleResults.afterFactory.cancelled === 1 &&
      JSON.stringify(lifecycleResults.afterFactory.views) === JSON.stringify([null]) &&
      lifecycleResults.afterFactory.current === null &&
      lifecycleResults.reentryOutcome === "stopped" &&
      lifecycleResults.reentryStopResolved &&
      lifecycleResults.reentryCancelled === 1 &&
      lifecycleResults.reentryHandle.closed === 1 &&
      lifecycleResults.reentryHandle.invalidated === 1 &&
      lifecycleResults.reentryFinalSource === "" &&
      JSON.stringify(lifecycleResults.reentryViews) === JSON.stringify([null]) &&
      lifecycleResults.reentryCurrent === null,
  );
  check(
    "scenario c cleanup failure fails closed with sanitized error and permanent stop",
    lifecycleResults.failedPresented === "presented" &&
      lifecycleResults.failedStopMessage === "Collaboration cleanup failed" &&
      lifecycleResults.failedAfter === "stopped" &&
      lifecycleResults.failedReplaceCalls === 0 &&
      lifecycleResults.failedCurrent === null,
  );
  recordScenario("c-async-lifecycle-fences", beforeC);

  // (d) Two independent page contexts exchanging encoded updates converge.
  const beforeD = checks;
  const contextD1 = await browser.newContext();
  const contextD2 = await browser.newContext();
  contexts.push(contextD1, contextD2);
  const pageD1 = await openPage(contextD1);
  const pageD2 = await openPage(contextD2);
  const convergeInitial =
    "\ufeff---\r\nnote: Cafe\u0301\r\n---\r\n\r\nAlpha and Beta 👩‍💻\r\n\r\n[[id:wiki|별]]\r\n<Unsupported />\r\nTail\r\n";
  const convergeAlpha = convergeInitial.indexOf("Alpha");
  const convergeBeta = convergeInitial.indexOf("Beta");
  const convergeExpected =
    convergeInitial.slice(0, convergeAlpha) +
    "**Alpha**" +
    convergeInitial.slice(convergeAlpha + 5, convergeBeta) +
    "BETA" +
    convergeInitial.slice(convergeBeta + 4);
  const convergeSeed = await pageD1.evaluate(
    ({ initial, title }) => window.c2.encodeBytes(window.c2.seed(initial, title)),
    { initial: convergeInitial, title: "Converge title" },
  );
  const d1Local = await pageD1.evaluate(
    async ({ initial, seed }) => {
      const c = window.c2;
      const replica = new c.SourceReplica();
      replica.merge(c.decodeBytes(seed, 384 * 1024));
      const initialVector = c.Y.encodeStateVector(replica.doc);
      const start = initial.indexOf("Alpha");
      const plan = new c.AnchoredSourceTransaction(
        replica,
        [
          { from: start, to: start, insert: "**" },
          { from: start + 5, to: start + 5, insert: "**" },
        ],
        [{ from: start, to: start + 5 }],
      );
      const applied = plan.apply();
      c.state.replica = replica;
      c.state.vector = initialVector;
      return {
        applied,
        body: replica.body.toString(),
        update: c.encodeBytes(c.Y.encodeStateAsUpdate(replica.doc, initialVector)),
      };
    },
    { initial: convergeInitial, seed: convergeSeed },
  );
  const d2Local = await pageD2.evaluate(
    async ({ initial, seed }) => {
      const c = window.c2;
      const replica = new c.SourceReplica();
      replica.merge(c.decodeBytes(seed, 384 * 1024));
      const initialVector = c.Y.encodeStateVector(replica.doc);
      const start = initial.indexOf("Beta");
      const plan = new c.AnchoredSourceTransaction(replica, [
        { from: start, to: start + 4, insert: "BETA" },
      ]);
      const applied = plan.apply();
      c.state.replica = replica;
      c.state.vector = initialVector;
      return {
        applied,
        body: replica.body.toString(),
        update: c.encodeBytes(c.Y.encodeStateAsUpdate(replica.doc, initialVector)),
      };
    },
    { initial: convergeInitial, seed: convergeSeed },
  );
  const d1Merged = await pageD1.evaluate(async (update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    const body = replica.body.toString();
    return {
      body,
      hash: await c.sha256Hex(c.encodeText(body)),
      undoStack: replica.undo.undoStack.length,
    };
  }, d2Local.update);
  const d2Merged = await pageD2.evaluate(async (update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    const body = replica.body.toString();
    return {
      body,
      hash: await c.sha256Hex(c.encodeText(body)),
      undoStack: replica.undo.undoStack.length,
    };
  }, d1Local.update);
  check(
    "scenario d independent page contexts apply local anchored edits without conflict",
    d1Local.applied &&
      d2Local.applied &&
      d1Local.body === convergeInitial.replace("Alpha", "**Alpha**") &&
      d2Local.body === convergeInitial.replace("Beta", "BETA"),
  );
  check(
    "scenario d encoded updates converge both page contexts byte-identically without overwrite",
    d1Merged.body === convergeExpected &&
      d2Merged.body === convergeExpected &&
      d1Merged.hash === d2Merged.hash &&
      d1Merged.hash === nodeHash(convergeExpected) &&
      d1Merged.undoStack === 1 &&
      d2Merged.undoStack === 1 &&
      d1Merged.body.includes("**Alpha**") &&
      d2Merged.body.includes("**Alpha**") &&
      d1Merged.body.includes("BETA") &&
      d2Merged.body.includes("BETA") &&
      d1Merged.body.startsWith("\ufeff---\r\nnote: Cafe\u0301\r\n---\r\n\r\n") &&
      d1Merged.body.endsWith("👩‍💻\r\n\r\n[[id:wiki|별]]\r\n<Unsupported />\r\nTail\r\n"),
  );
  const d1Undo = await pageD1.evaluate(async () => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.undo.undo();
    const body = replica.body.toString();
    return { body, hash: await c.sha256Hex(c.encodeText(body)) };
  });
  const d2BeforeUndoCheck = await pageD2.evaluate(() => window.c2.state.replica.body.toString());
  check(
    "scenario d page 1 undo removes only local formatting and keeps peer edit intact",
    d1Undo.body ===
      convergeInitial.slice(0, convergeBeta) + "BETA" + convergeInitial.slice(convergeBeta + 4) &&
      d1Undo.hash ===
        nodeHash(
          convergeInitial.slice(0, convergeBeta) + "BETA" + convergeInitial.slice(convergeBeta + 4),
        ) &&
      d2BeforeUndoCheck === convergeExpected,
  );
  const d1Redo = await pageD1.evaluate(() => {
    const replica = window.c2.state.replica;
    replica.undo.redo();
    return replica.body.toString();
  });
  const d2Undo = await pageD2.evaluate(async () => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.undo.undo();
    const body = replica.body.toString();
    return { body, hash: await c.sha256Hex(c.encodeText(body)) };
  });
  const d1BeforeD2Undo = await pageD1.evaluate(() => window.c2.state.replica.body.toString());
  const expectedD2Undo =
    convergeInitial.slice(0, convergeAlpha) +
    "**Alpha**" +
    convergeInitial.slice(convergeAlpha + 5);
  check(
    "scenario d page 1 redo restores convergence while page 2 undo keeps peer formatting",
    d1Redo === convergeExpected &&
      d1BeforeD2Undo === convergeExpected &&
      d2Undo.body === expectedD2Undo &&
      d2Undo.hash === nodeHash(expectedD2Undo),
  );
  const d2Redo = await pageD2.evaluate(() => {
    const replica = window.c2.state.replica;
    replica.undo.redo();
    return replica.body.toString();
  });
  check(
    "scenario d page 2 redo restores byte-identical convergence in both page contexts",
    d2Redo === convergeExpected && d1Redo === convergeExpected,
  );
  const d1Full = await pageD1.evaluate(() =>
    window.c2.encodeBytes(window.c2.Y.encodeStateAsUpdate(window.c2.state.replica.doc)),
  );
  const d2Full = await pageD2.evaluate(() =>
    window.c2.encodeBytes(window.c2.Y.encodeStateAsUpdate(window.c2.state.replica.doc)),
  );
  const d1AfterFullSync = await pageD1.evaluate((update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    return replica.body.toString();
  }, d2Full);
  const d2AfterFullSync = await pageD2.evaluate((update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    return replica.body.toString();
  }, d1Full);
  check(
    "scenario d full state exchange after local undo/redo converges both contexts",
    d1AfterFullSync === convergeExpected && d2AfterFullSync === convergeExpected,
  );

  const d1Round = await pageD1.evaluate(async () => {
    const c = window.c2;
    const replica = c.state.replica;
    const vector = c.Y.encodeStateVector(replica.doc);
    const at = replica.body.toString().indexOf("Tail");
    const plan = new c.AnchoredSourceTransaction(replica, [{ from: at, to: at, insert: "<A>" }]);
    const applied = plan.apply();
    return {
      applied,
      update: c.encodeBytes(c.Y.encodeStateAsUpdate(replica.doc, vector)),
    };
  });
  const d2Round = await pageD2.evaluate(async () => {
    const c = window.c2;
    const replica = c.state.replica;
    const vector = c.Y.encodeStateVector(replica.doc);
    const at = replica.body.toString().indexOf("Tail");
    const plan = new c.AnchoredSourceTransaction(replica, [{ from: at, to: at, insert: "<B>" }]);
    const applied = plan.apply();
    return {
      applied,
      update: c.encodeBytes(c.Y.encodeStateAsUpdate(replica.doc, vector)),
    };
  });
  const d1RoundMerged = await pageD1.evaluate(async (update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    return replica.body.toString();
  }, d2Round.update);
  const d2RoundMerged = await pageD2.evaluate(async (update) => {
    const c = window.c2;
    const replica = c.state.replica;
    replica.merge(c.decodeBytes(update, 384 * 1024));
    return replica.body.toString();
  }, d1Round.update);
  check(
    "scenario d concurrent same-point insertions converge with both edits preserved",
    d1Round.applied &&
      d2Round.applied &&
      d1RoundMerged === d2RoundMerged &&
      d1RoundMerged.includes("<A>") &&
      d1RoundMerged.includes("<B>") &&
      d1RoundMerged.replace("<A>", "").replace("<B>", "") === convergeExpected,
  );
  const d1RoundUndo = await pageD1.evaluate(() => {
    const replica = window.c2.state.replica;
    replica.undo.undo();
    return replica.body.toString();
  });
  const d2RoundUndo = await pageD2.evaluate(() => {
    const replica = window.c2.state.replica;
    replica.undo.undo();
    return replica.body.toString();
  });
  check(
    "scenario d same-point local undo removes only own marker and retains peer marker",
    !d1RoundUndo.includes("<A>") &&
      d1RoundUndo.includes("<B>") &&
      d1RoundUndo.replace("<B>", "") === convergeExpected &&
      !d2RoundUndo.includes("<B>") &&
      d2RoundUndo.includes("<A>") &&
      d2RoundUndo.replace("<A>", "") === convergeExpected,
  );
  recordScenario("d-two-context-convergence", beforeD);

  // (e) Fresh state snapshots, clean teardown and missing-Playwright safety.
  const beforeE = checks;
  const freshPage = await openPage(context);
  await freshPage.evaluate(() => {
    window.__staleMarker = { run: "previous", body: "stale" };
    window.c2.state.temporary = "stale";
  });
  await freshPage.reload();
  await freshPage.waitForFunction(() => window.c2?.ready === true);
  const freshSnapshot = await freshPage.evaluate(async () => {
    const c = window.c2;
    const initial = "\ufeff# Fresh\r\n\r\nCafe\u0301 별\r\n";
    const replica = new c.SourceReplica();
    replica.merge(c.seed(initial, "Fresh title"));
    const before = replica.body.toString();
    const beforeHash = await c.sha256Hex(c.encodeText(before));
    const plan = new c.AnchoredSourceTransaction(replica, [
      { from: initial.length, to: initial.length, insert: "After" },
    ]);
    const applied = plan.apply();
    const after = replica.body.toString();
    const afterHash = await c.sha256Hex(c.encodeText(after));
    replica.undo.undo();
    const undone = replica.body.toString();
    const undoneHash = await c.sha256Hex(c.encodeText(undone));
    replica.destroy();
    return {
      staleMarker: typeof window.__staleMarker,
      stateKeys: Object.keys(c.state),
      ready: c.ready === true,
      before,
      beforeHash,
      applied,
      after,
      afterHash,
      undone,
      undoneHash,
    };
  });
  check(
    "scenario e reload exposes fresh page globals and current module snapshot",
    freshSnapshot.staleMarker === "undefined" &&
      freshSnapshot.ready &&
      freshSnapshot.stateKeys.length === 0 &&
      freshSnapshot.before === "\ufeff# Fresh\r\n\r\nCafe\u0301 별\r\n" &&
      freshSnapshot.beforeHash === nodeHash("\ufeff# Fresh\r\n\r\nCafe\u0301 별\r\n"),
  );
  check(
    "scenario e fresh edit and undo snapshots reflect current source bytes without stale logs",
    freshSnapshot.applied &&
      freshSnapshot.after === "\ufeff# Fresh\r\n\r\nCafe\u0301 별\r\nAfter" &&
      freshSnapshot.afterHash === nodeHash("\ufeff# Fresh\r\n\r\nCafe\u0301 별\r\nAfter") &&
      freshSnapshot.undone === freshSnapshot.before &&
      freshSnapshot.undoneHash === freshSnapshot.beforeHash,
  );
  if (!process.env.GRAPHSTEAD_SOURCE_BROWSER_PROBE) {
    const beforeProbeDirs = scratchDirs();
    const missingModule = join(scratch, "missing-playwright-module.mjs");
    const probe = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      env: {
        ...process.env,
        GRAPHSTEAD_PLAYWRIGHT_MODULE: missingModule,
        GRAPHSTEAD_SOURCE_BROWSER_PROBE: "1",
      },
      encoding: "utf8",
      timeout: 60000,
    });
    const afterProbeDirs = scratchDirs();
    const probeStderr = probe.stderr || "";
    check(
      "scenario e missing Playwright module exits nonzero with module error for absent scratch path",
      probe.status !== 0 &&
        probe.status !== null &&
        probeStderr.includes("ERR_MODULE_NOT_FOUND") &&
        probeStderr.includes(`Cannot find module '${missingModule}'`),
    );
    check(
      "scenario e missing Playwright path leaves zero leftover temp dirs",
      JSON.stringify(beforeProbeDirs) === JSON.stringify(afterProbeDirs) &&
        !existsSync(missingModule),
    );
  }
  recordScenario("e-fresh-state-and-missing-playwright", beforeE);

  check("real browser run produced zero page errors", pageErrors.length === 0);
} catch (error) {
  failure = error;
} finally {
  for (const activeContext of contexts) {
    await activeContext.close().catch(() => {});
  }
  if (browser) await browser.close().catch(() => {});
  if (server?.listening) {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
if (failure) {
  if (pageErrors.length > 0) console.error("Page errors:", pageErrors);
  throw failure;
}
check(
  "teardown closed all pages, contexts and browser",
  pages.every((page) => page.isClosed()) && (!browser || browser.isConnected() === false),
);
check(
  "teardown removed scratch directory and left zero matching temp artifacts",
  !existsSync(scratch) && JSON.stringify(scratchDirs()) === JSON.stringify(baselineScratchDirs),
);
const scenarioCheckCount = Object.values(scenarioCounts).reduce((sum, count) => sum + count, 0);
const fixedChecks = checks - scenarioCheckCount;
const expectedScenarioNames = Object.keys(expectedScenarioCounts);
const actualScenarioNames = Object.keys(scenarioCounts);
const scenarioCountsMatch =
  actualScenarioNames.length === expectedScenarioNames.length &&
  expectedScenarioNames.every((name) => scenarioCounts[name] === expectedScenarioCounts[name]);
if (
  fixedHeadChecks !== 4 ||
  fixedChecks !== expectedFixedChecks ||
  checks !== expectedTotalChecks ||
  !scenarioCountsMatch
) {
  throw new Error(
    `Incomplete source browser verification: checks=${checks} fixed=${fixedChecks} scenarios=${JSON.stringify(scenarioCounts)}`,
  );
}
console.log(
  JSON.stringify({
    checks,
    scenarioCounts,
    pass: true,
    userAgent: environment.userAgent,
    transport: "synthetic encoded Yjs updates",
    acceptance:
      "real Chromium source transactions, Web Crypto/TextEncoder codecs and lifecycle ticks only; not live WSS, identity, persistence or full-stack",
  }),
);
