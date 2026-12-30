import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const { build } = createRequire(new URL("../frontend/package.json", import.meta.url))("esbuild");
const dist = process.argv[2] || "frontend/dist";
const LOCALES = { en, ko };

const WORKSPACE = "00000000-0000-4000-8000-0000000000aa";
const OTHER_WORKSPACE = "00000000-0000-4000-8000-0000000000ab";
const NOTE_A = "00000000-0000-4000-8000-0000000000b1";
const NOTE_B = "00000000-0000-4000-8000-0000000000b2";
const SHARED_NOTE = "00000000-0000-4000-8000-0000000000b3";
const EPOCH = "00000000-0000-4000-8000-0000000000c1";
const PEER_HANDLE = "ah_00000000000000000000000000000001";
const PEER_NAME = "Peer Chosen";
const OWNER_EMAIL = "owner@example.invalid";
const OWNER_CHOSEN = "Owner Chosen";
const PEER_SELECTION = {
  root: "body",
  anchor: { kind: "item", client: 1, clock: 1, assoc: -1 },
  head: { kind: "item", client: 1, clock: 2, assoc: 0 },
};

function allowedSettings(overrides = {}) {
  return {
    deployment_enabled: true,
    opt_out: false,
    scope: "editors_only",
    ...overrides,
  };
}

function peerParticipant(overrides = {}) {
  return {
    handle: PEER_HANDLE,
    color: "teal",
    selection: PEER_SELECTION,
    ttl_remaining_ms: 30000,
    display_name: PEER_NAME,
    ...overrides,
  };
}

function noteRecord(id, workspaceId, title) {
  return {
    id,
    workspace_id: workspaceId,
    title,
    body: `# ${title}\n\nSynthetic body`,
    rev: 2,
    indexed: 2,
    updated: "2026-01-01T00:00:00Z",
  };
}

function createHarness({
  role = "editor",
  write = true,
  settings = allowedSettings(),
  username = OWNER_EMAIL,
  displayName = OWNER_CHOSEN,
} = {}) {
  const notes = new Map([
    [NOTE_A, noteRecord(NOTE_A, WORKSPACE, "Synthetic page A")],
    [NOTE_B, noteRecord(NOTE_B, WORKSPACE, "Synthetic page B")],
    [SHARED_NOTE, noteRecord(SHARED_NOTE, OTHER_WORKSPACE, "Shared page S")],
  ]);
  const noteWrites = new Map([
    [NOTE_A, write],
    [NOTE_B, write],
    [SHARED_NOTE, write],
  ]);
  return {
    role,
    username,
    displayName,
    settings: { ...settings },
    notes,
    noteWrites,
    settingsGets: [],
    putRequests: [],
    puts: [],
    connections: [],
    frames: [],
    snapshotParticipants: [],
    autoSnapshot: true,
    snapshotDelayMs: 10,
    getGates: new Map(),
    putGates: new Map(),
    epoch: EPOCH,
  };
}

async function waitFor(predicate, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function localizedStatus(lang, key) {
  const presence = LOCALES[lang].awareness.presence;
  return `${presence.regionLabel}: ${presence[key]}`;
}

async function attachHttpRoutes(page, h, label) {
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const api = path.slice(4);
    const method = req.method();
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const file = join(dist, basename(path));
      return route.fulfill({
        path: existsSync(file) ? file : join("app", path),
      });
    }
    if (api === "/settings/awareness" && method === "GET") {
      const entry = { label, at: Date.now(), index: h.settingsGets.length };
      h.settingsGets.push(entry);
      let gate = h.getGates.get(label);
      if (typeof gate === "function") gate = gate(entry);
      if (gate) await gate;
      try {
        const result = await route.fulfill({ json: h.settings });
        entry.resolvedAt = Date.now();
        return result;
      } catch {
        return;
      }
    }
    if (api === "/settings/awareness" && method === "PUT") {
      const body = req.postDataJSON();
      if (
        !body ||
        typeof body.opt_out !== "boolean" ||
        Object.keys(body).length !== 1
      ) {
        return route.fulfill({ status: 400, json: { detail: "Invalid awareness settings request" } });
      }
      const entry = { label, body, at: Date.now(), index: h.putRequests.length };
      h.putRequests.push(entry);
      h.puts.push(body);
      h.settings = { ...h.settings, opt_out: body.opt_out };
      const responseSettings = h.settings;
      let gate = h.putGates.get(label);
      if (typeof gate === "function") gate = gate(entry);
      if (gate) await gate;
      try {
        return await route.fulfill({ json: responseSettings });
      } catch {
        return;
      }
    }
    const permMatch = api.match(/^\/notes\/([^/]+)\/permissions$/);
    if (permMatch && method === "GET") {
      const noteId = decodeURIComponent(permMatch[1]);
      return route.fulfill({
        json: {
          id: noteId,
          read: true,
          write: h.noteWrites.get(noteId) === true,
          admin: false,
          restricted: false,
          parent_id: null,
          grants: [],
        },
      });
    }
    const transcribeMatch = api.match(/^\/notes\/([^/]+)\/transcribe$/);
    if (transcribeMatch && method === "GET") {
      return route.fulfill({
        json: { enabled: false, ready: false, config_version: null },
      });
    }
    const annotationMatch = api.match(/^\/notes\/([^/]+)\/annotations$/);
    if (annotationMatch) {
      return route.fulfill({
        json: {
          manual: { rev: 0, tags: [], categories: [], related: [], suppressions: {} },
          related: [],
          derived: null,
        },
      });
    }
    const versionMatch = api.match(/^\/notes\/([^/]+)\/versions$/);
    if (versionMatch && method === "GET") {
      const note = h.notes.get(decodeURIComponent(versionMatch[1]));
      return route.fulfill({
        json: {
          id: note?.id ?? decodeURIComponent(versionMatch[1]),
          current_rev: note?.rev ?? 1,
          items: [],
          next_before_rev: null,
          collaborative: false,
        },
      });
    }
    const noteMatch = api.match(/^\/notes\/([^/]+)$/);
    if (noteMatch && method === "GET") {
      const note = h.notes.get(decodeURIComponent(noteMatch[1]));
      if (!note) return route.fulfill({ status: 404, json: { detail: "Note not found" } });
      return route.fulfill({ json: note });
    }
    if (api === "/notes" && method === "GET") {
      return route.fulfill({
        json: [...h.notes.values()]
          .filter((note) => note.workspace_id === WORKSPACE)
          .map(({ id, workspace_id, title, rev, indexed, updated }) => ({
            id,
            workspace_id,
            title,
            rev,
            indexed,
            updated,
          })),
      });
    }
    if (api.startsWith("/backlinks/")) return route.fulfill({ json: [] });
    const fixed = {
      "/session": {
        csrf: "synthetic",
        workspace_id: WORKSPACE,
        role: h.role,
        user: {
          id: "synthetic-owner",
          username: h.username,
          display_name: h.displayName,
          is_admin: false,
        },
      },
      "/workspaces": [{ id: WORKSPACE, name: "Synthetic workspace", role: h.role }],
      "/shared-notes": [],
      "/plugins/installed": [],
      "/databases": [],
      "/graph": { nodes: [], edges: [] },
      "/status": { jobs: [], indexed: 2, total: 2 },
      "/organization/settings": { enabled: false, rev: 1 },
      "/jev/settings": null,
      "/setup/status": { enabled: false },
      "/preview-blocks": { html: ["<p>Synthetic body</p>"] },
      "/agent/settings": {
        enabled: false,
        provider_id: null,
        config_id: null,
        base_url: "",
        model: "",
        has_api_key: false,
        reasoning_effort: null,
        providers: [],
      },
      "/agent/models": { config_id: null, groups: [] },
      "/agent/desktop-status": { running: true, connected: false, pending: false },
      "/workspace/me/navigation": {
        rev: 0,
        updated_at: null,
        pinned_note_ids: [],
        recent_note_ids: [],
        recent_enabled: true,
        section_order: ["favorites", "recent", "shared", "databases", "pages"],
        section_hidden: [],
        section_collapsed: [],
        landing_note_id: null,
      },
    };
    if (api in fixed) return route.fulfill({ json: fixed[api] });
    return route.fulfill({ json: [] });
  });
}

function sendSnapshot(conn, participants = conn.h.snapshotParticipants, options = {}) {
  if (conn.closed) return;
  conn.send({
    type: "awareness_snapshot",
    version: 1,
    epoch: options.epoch ?? conn.h.epoch,
    seq: options.seq ?? 0,
    participants,
  });
}

async function attachWsRoute(page, h, label) {
  await page.routeWebSocket(
    (url) => url.pathname.endsWith("/awareness/ws"),
    (ws) => {
      const parsed = new URL(ws.url());
      const conn = {
        h,
        label,
        url: ws.url(),
        protocols: ws.protocols(),
        noteId: parsed.pathname.split("/")[3],
        workspaceId: parsed.searchParams.get("workspace"),
        messages: [],
        frames: [],
        closed: false,
        openedAt: Date.now(),
        route: ws,
        send(frame) {
          if (conn.closed) return;
          try {
            ws.send(JSON.stringify(frame));
          } catch {
            // The page may have closed while a test snapshot was in flight.
          }
        },
      };
      h.connections.push(conn);
      ws.onMessage((message) => {
        const text = typeof message === "string" ? message : message.toString("utf8");
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          frame = { type: "invalid" };
        }
        conn.messages.push(frame);
        conn.frames.push({ frame, at: Date.now() });
        h.frames.push({ conn, frame, at: Date.now() });
      });
      ws.onClose(() => {
        conn.closed = true;
      });
      if (h.autoSnapshot) {
        const participants = h.snapshotParticipants;
        setTimeout(() => sendSnapshot(conn, participants), h.snapshotDelayMs);
      }
    },
  );
}

async function preparePage(
  browser,
  {
    width = 1440,
    height = 900,
    theme = "light",
    lang = "en",
    h,
    label,
    context = null,
  },
) {
  const page = context
    ? await context.newPage()
    : await browser.newPage({
        locale: lang === "ko" ? "ko-KR" : "en-US",
        viewport: { width, height },
        colorScheme: theme,
      });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(
    ({ theme, lang }) => {
      localStorage.setItem("wiki-theme", theme);
      localStorage.setItem("graphstead-lang", lang);
    },
    { theme, lang },
  );
  await attachHttpRoutes(page, h, label);
  await attachWsRoute(page, h, label);
  return { page, errors, label, lang };
}

async function gotoNote(
  page,
  noteId = NOTE_A,
  workspace = WORKSPACE,
  origin = "https://example.invalid",
) {
  await page.goto(`${origin}/?workspace=${workspace}&note=${noteId}`);
  await page.locator("#note-title").waitFor();
  await page.locator(".awareness-overlay").waitFor();
}

async function waitForLiveOverlay(page, lang, peerName = PEER_NAME) {
  await page.waitForFunction(
    ({ expected, peer }) => {
      const overlay = document.querySelector('[data-awareness-overlay="true"]');
      if (!overlay) return false;
      if (overlay.getAttribute("data-awareness-status") !== "live") return false;
      if (overlay.getAttribute("aria-label") !== expected) return false;
      const labels = [...overlay.querySelectorAll(".awareness-presence-label")];
      return labels.some((node) => (node.textContent || "").includes(peer));
    },
    { expected: localizedStatus(lang, "statusLive"), peer: peerName },
  );
}

async function assertOverlayGeometry(page) {
  const info = await page.evaluate(() => {
    const overlay = document.querySelector('[data-awareness-overlay="true"]');
    if (!overlay) return null;
    const style = getComputedStyle(overlay);
    const rect = overlay.getBoundingClientRect();
    const labels = overlay.querySelectorAll(".awareness-presence-label");
    return {
      pointerEvents: style.pointerEvents,
      outsideEditable:
        overlay.closest(
          '[contenteditable="true"], textarea, input, .milkdown, .rich-segment, .blk, #blocks, [role="textbox"]',
        ) === null,
      insidePage: overlay.closest(".page") !== null,
      overlayWithinViewport:
        rect.left >= -1 && rect.right <= window.innerWidth + 1 && rect.width <= window.innerWidth + 1,
      labelsWithinViewport: [...labels].every((label) => {
        const box = label.getBoundingClientRect();
        return box.left >= -1 && box.right <= window.innerWidth + 1;
      }),
      htmlOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      bodyOverflow: document.body.scrollWidth <= window.innerWidth,
    };
  });
  assert.ok(info, "overlay must exist");
  assert.equal(info.pointerEvents, "none");
  assert.equal(info.outsideEditable, true);
  assert.equal(info.insidePage, true);
  assert.equal(info.overlayWithinViewport, true);
  assert.equal(info.labelsWithinViewport, true);
  assert.equal(info.htmlOverflow, true);
  assert.equal(info.bodyOverflow, true);
}

async function collectStorage(page) {
  return page.evaluate(async () => {
    const result = {
      localStorage: JSON.stringify(localStorage),
      sessionStorage: JSON.stringify(sessionStorage),
      indexedDB: "",
    };
    if (typeof indexedDB.databases !== "function") return result;
    const databases = await indexedDB.databases();
    const dump = [];
    for (const info of databases) {
      if (!info.name) continue;
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(info.name);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
      try {
        for (const storeName of Array.from(db.objectStoreNames)) {
          const tx = db.transaction(storeName, "readonly");
          const store = tx.objectStore(storeName);
          const values = await new Promise((resolve, reject) => {
            const req = store.getAll();
            req.onerror = () => reject(req.error);
            req.onsuccess = () => resolve(req.result);
          });
          dump.push({ database: info.name, store: storeName, values });
        }
      } finally {
        db.close();
      }
    }
    result.indexedDB = JSON.stringify(dump);
    return result;
  });
}

async function assertNoAwarenessPersistence(page) {
  const storage = await collectStorage(page);
  const forbidden = [
    PEER_NAME,
    PEER_HANDLE,
    EPOCH,
    "awareness_snapshot",
    "awareness_event",
    "graphstead-awareness-v1",
  ];
  for (const value of forbidden) {
    assert.equal(
      storage.localStorage.includes(value),
      false,
      `localStorage leaked awareness value: ${value}`,
    );
    assert.equal(
      storage.sessionStorage.includes(value),
      false,
      `sessionStorage leaked awareness value: ${value}`,
    );
    assert.equal(
      storage.indexedDB.includes(value),
      false,
      `IndexedDB leaked awareness value: ${value}`,
    );
  }
}

async function openAwarenessSettings(page, width, lang) {
  if (
    width === 390 &&
    !(await page
      .locator(".drawer")
      .isVisible()
      .catch(() => false))
  ) {
    await page.locator("[data-sidebar-toggle=true]:visible").first().click();
  }
  await page.locator(".account:visible").first().click();
  const menu = page.locator(".pop.account-menu");
  await menu.waitFor();
  await menu
    .locator('[role="menuitem"]')
    .filter({ hasText: lang === "ko" ? "설정" : "Settings" })
    .click();
  await page.locator(".settings-dialog, .settings-dlg").first().waitFor();
  const section = page.locator(".awareness-settings");
  await section.locator('[data-awareness-toggle="true"]').waitFor();
  return section;
}

async function openSidebarNote(page, width, title) {
  if (
    width === 390 &&
    !(await page
      .locator(".drawer")
      .isVisible()
      .catch(() => false))
  ) {
    await page.locator("[data-sidebar-toggle=true]:visible").first().click();
  }
  const row = page
    .locator(`.notion-tree:visible [role="treeitem"][aria-label="${title}"] .page-name`)
    .first();
  await row.waitFor();
  await row.click();
  if (width === 390) {
    await page.keyboard.press("Escape");
    await page.locator(".drawer").waitFor({ state: "hidden" });
  }
  await page.waitForFunction(
    (wanted) => document.querySelector("#note-title")?.value === wanted,
    title,
  );
}

// Exercise both real save callbacks while changing scope without a page reload.
async function checkSaveFailures(browser) {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    stdin: {
      resolveDir: join(process.cwd(), "frontend"),
      loader: "tsx",
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { useAwarenessSettings } from "./presentation/use-awareness";
        import { AwarenessSettingsSection } from "./presentation/awareness-settings";

        const root = createRoot(document.body);
        window.events = { gets: 0, broadcasts: [], clears: 0 };
        BroadcastChannel.prototype.postMessage = message => window.events.broadcasts.push(message);
        function api(path, options) {
          if (options?.method === "PUT") {
            return new Promise((resolve, reject) => {
              window.finishSave = rejected => rejected ? reject(new Error("PUT failed")) : resolve({});
            });
          }
          window.events.gets++;
          if (window.holdRead) return new Promise(resolve => { window.finishRead = resolve; });
          return window.allowed;
        }
        function Fixture({ sessionIdentity, workspaceId }) {
          const state = useAwarenessSettings({ api, authenticated: true, sessionIdentity, workspaceId });
          React.useLayoutEffect(() => {
            if (!state.settings) window.events.clears++;
          }, [state.settings]);
          return <AwarenessSettingsSection api={api} onNotify={() => {}}
            settings={state.settings} loading={!state.loaded}
            onBeginSave={state.beginSave} onSaved={state.applySaved} onReconcile={state.reconcile} />;
        }
        window.renderScope = (user, workspace) =>
          root.render(<Fixture sessionIdentity={user} workspaceId={workspace} />);
      `,
    },
  });
  for (const change of ["user", "workspace", "none"]) {
    for (const rejected of [false, true]) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        page.setDefaultTimeout(4000);
        await page.addScriptTag({ content: outputFiles[0].text });
        await page.evaluate(([allowed, workspace]) => {
          window.allowed = allowed;
          window.renderScope("owner", workspace);
        }, [allowedSettings(), WORKSPACE]);
        const submit = page.locator(".awareness-form button[type=submit]");
        await page.locator("[data-awareness-toggle]").click();
        await submit.click();
        await page.waitForFunction(() => !!window.finishSave);
        if (change !== "none") {
          await page.evaluate(([user, workspace]) => window.renderScope(user, workspace), [
            change === "user" ? "other" : "owner",
            change === "workspace" ? OTHER_WORKSPACE : WORKSPACE,
          ]);
          await page.waitForFunction(() => window.events.gets === 2);
          await submit.waitFor();
          await page.locator('[data-awareness-toggle][aria-checked="true"]').waitFor();
        }
        await page.evaluate((reject) => {
          window.events.clears = 0;
          window.holdRead = true;
          window.finishSave(reject);
        }, rejected);
        if (change === "none") {
          await page.locator(".awareness-loading").waitFor();
          await page.evaluate(() => window.finishRead(window.allowed));
        }
        await page.locator(".awareness-form button[type=submit]:enabled").waitFor();
        assert.deepEqual(await page.evaluate(() => window.events), {
          gets: 2,
          broadcasts: change === "none" ? [{ type: "awareness_preference_changed" }] : [],
          clears: change === "none" ? 1 : 0,
        });
        assert.equal(await page.locator(".awareness-error").count(), change === "none" ? 1 : 0);
        assert.deepEqual(errors, []);
        console.log("PASS awareness PUT failure", { change, rejected });
      } finally {
        await page.close();
      }
    }
  }
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  // A's older opt-out completes after B re-enables. Keep Settings mounted throughout.
  {
    const context = await browser.newContext();
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const a = await preparePage(browser, { h, label: "mounted-A", context });
    const b = await preparePage(browser, { h, label: "mounted-B", context });
    const held = Promise.withResolvers();
    h.putGates.set(a.label, held.promise);
    try {
      await gotoNote(a.page);
      await waitForLiveOverlay(a.page, "en");
      const formA = await openAwarenessSettings(a.page, 1440, "en");
      const toggleA = formA.locator("[data-awareness-toggle]");
      await toggleA.click();
      const refresh = a.page.waitForResponse("**/api/settings/awareness");
      await a.page.evaluate(() => window.dispatchEvent(new Event("focus")));
      assert.equal((await (await refresh).json()).opt_out, false);
      await waitForLiveOverlay(a.page, "en");
      assert.equal(await toggleA.getAttribute("aria-checked"), "false", "focus lost unsaved edit");
      await formA.locator("button[type=submit]").click();
      await waitFor(() => h.settings.opt_out, "A committed opt-out");

      await gotoNote(b.page);
      const formB = await openAwarenessSettings(b.page, 1440, "en");
      const toggleB = formB.locator("[data-awareness-toggle]");
      assert.equal(await toggleB.getAttribute("aria-checked"), "false");
      await toggleB.click();
      const enabled = a.page.waitForResponse(
        (response) => response.url().endsWith("/api/settings/awareness") &&
          response.request().method() === "GET",
      );
      await formB.locator("button[type=submit]").click();
      assert.equal((await (await enabled).json()).opt_out, false);
      await waitForLiveOverlay(a.page, "en");

      const reconciled = a.page.waitForResponse(
        (response) => response.url().endsWith("/api/settings/awareness") &&
          response.request().method() === "GET",
      );
      held.resolve();
      assert.equal((await (await reconciled).json()).opt_out, false);
      await waitForLiveOverlay(a.page, "en");
      await formA.locator("button[type=submit]:enabled").waitFor();
      assert.equal(await toggleA.getAttribute("aria-checked"), "true", "A must show live presence");
      assert.deepEqual([...a.errors, ...b.errors], []);
      console.log("PASS mounted switch follows newer cross-tab opt-in");
    } finally {
      held.resolve();
      await context.close();
    }
  }
  await checkSaveFailures(browser);
  // Matrix: desktop/390px, light/dark, EN/KO, ON connection, peer, selection,
  // pointer-transparent overlay outside editable DOM and zero overflow/persistence.
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["en", "ko"]) {
        const h = createHarness();
        h.snapshotParticipants = [peerParticipant()];
        const { page, errors } = await preparePage(browser, {
          width,
          height,
          theme,
          lang,
          h,
          label: `matrix-${width}-${height}-${theme}-${lang}`,
        });
        try {
          await gotoNote(page);
          await waitFor(() => h.connections.length === 1, "matrix awareness connection");
          const conn = h.connections[0];
          const socketUrl = new URL(conn.url);
          assert.equal(socketUrl.origin, "wss://example.invalid");
          assert.equal(socketUrl.pathname, `/api/notes/${NOTE_A}/awareness/ws`);
          assert.equal(socketUrl.searchParams.get("workspace"), WORKSPACE);
          assert.deepEqual([...socketUrl.searchParams.keys()], ["workspace"]);
          assert.deepEqual(conn.protocols, ["graphstead-awareness-v1"]);
          await waitForLiveOverlay(page, lang);
          const indicator = page.locator(
            ".awareness-presence-label [data-awareness-selection='true']",
          );
          await indicator.waitFor();
          assert.equal(await indicator.count(), 1);
          await waitFor(
            () =>
              conn.messages.some(
                (frame) => frame.type === "awareness" && frame.state === "active",
              ),
            "matrix active frame",
          );
          const active = conn.messages.find(
            (frame) => frame.type === "awareness" && frame.state === "active",
          );
          assert.equal(active.version, 1);
          assert.equal(active.epoch, EPOCH);
          assert.equal(active.display_name, OWNER_CHOSEN);
          assert.equal(JSON.stringify(active).includes(OWNER_EMAIL), false);
          await assertOverlayGeometry(page);
          await assertNoAwarenessPersistence(page);
          assert.deepEqual(errors, []);
          console.log("PASS matrix", width, height, theme, lang);
        } catch (error) {
          console.error("FAIL matrix", width, height, theme, lang, errors, error);
          process.exitCode = 1;
          throw error;
        } finally {
          await page.close();
        }
      }
    }
  }

  // P1-1: login-derived display names are suppressed; a distinct chosen name publishes.
  for (const identity of [
    {
      username: "synthetic-login",
      displayName: "  Synthetic-Login  ",
      forbidden: "synthetic-login",
    },
    {
      username: "alice@example.invalid",
      displayName: "ALICE",
      forbidden: "alice",
    },
  ]) {
    const h = createHarness(identity);
    h.snapshotParticipants = [peerParticipant()];
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label: `login-derived-${identity.username}`,
    });
    try {
      await gotoNote(page);
      await waitFor(() => h.connections.length === 1, "login-derived connection");
      const conn = h.connections[0];
      await waitFor(
        () =>
          conn.messages.some(
            (frame) => frame.type === "awareness" && frame.state === "active",
          ),
        "login-derived active frame",
      );
      const active = conn.messages.find(
        (frame) => frame.type === "awareness" && frame.state === "active",
      );
      assert.equal(Object.prototype.hasOwnProperty.call(active, "display_name"), false);
      assert.equal(JSON.stringify(active).toLowerCase().includes(identity.forbidden), false);
      assert.deepEqual(errors, []);
      console.log("PASS login-derived display_name suppressed", identity.username);
    } catch (error) {
      console.error("FAIL login-derived display_name", identity.username, errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // P2-5: eight peers at 390px cap visible rows with +N and never intersect #note-title.
  for (const theme of ["light", "dark"]) {
    for (const lang of ["en", "ko"]) {
      const h = createHarness();
      h.snapshotParticipants = Array.from({ length: 8 }, (_, index) =>
        peerParticipant({
          handle: `ah_${String(index + 1).padStart(32, "0")}`,
          color: ["teal", "coral", "amber", "cobalt", "plum", "olive", "crimson", "slate"][
            index
          ],
          display_name:
            index === 0
              ? "Peer One Long Chosen Name"
              : index === 1
                ? "Peer Two Long Chosen Name"
                : `Peer ${index + 1} Chosen`,
          selection: index % 2 === 0 ? PEER_SELECTION : null,
        }),
      );
      const { page, errors } = await preparePage(browser, {
        width: 390,
        height: 844,
        theme,
        lang,
        h,
        label: `peers-${theme}-${lang}`,
      });
      try {
        await gotoNote(page);
        await page.waitForFunction(
          (aria) => {
            const overlay = document.querySelector('[data-awareness-overlay="true"]');
            return (
              overlay?.getAttribute("aria-label") === aria &&
              overlay.querySelectorAll(".awareness-presence-label").length === 2
            );
          },
          localizedStatus(lang, "statusLive"),
        );
        const overflow = page.locator(".awareness-presence-overflow");
        await overflow.waitFor();
        assert.equal((await overflow.innerText()).trim(), "+6");
        const geometry = await page.evaluate(() => {
          const title = document.querySelector("#note-title");
          const overlay = document.querySelector('[data-awareness-overlay="true"]');
          const nodes = [
            ...overlay.querySelectorAll(
              ".awareness-presence-label, .awareness-presence-overflow",
            ),
          ];
          const titleBox = title.getBoundingClientRect();
          const boxes = nodes.map((node) => node.getBoundingClientRect());
          const overlaps = boxes.filter(
            (box) =>
              !(
                box.right <= titleBox.left ||
                box.left >= titleBox.right ||
                box.bottom <= titleBox.top ||
                box.top >= titleBox.bottom
              ),
          ).length;
          return {
            overlaps,
            nodes: nodes.length,
            titleTop: titleBox.top,
            maxLabelBottom: Math.max(...boxes.map((box) => box.bottom)),
            htmlOverflow: document.documentElement.scrollWidth <= window.innerWidth,
            bodyOverflow: document.body.scrollWidth <= window.innerWidth,
            boxesWithinViewport: boxes.every(
              (box) => box.left >= -1 && box.right <= window.innerWidth + 1,
            ),
          };
        });
        assert.equal(geometry.nodes, 3);
        assert.equal(geometry.overlaps, 0, JSON.stringify(geometry));
        assert.equal(geometry.htmlOverflow, true);
        assert.equal(geometry.bodyOverflow, true);
        assert.equal(geometry.boxesWithinViewport, true);
        await assertOverlayGeometry(page);
        assert.deepEqual(errors, []);
        console.log("PASS 8-peer 390 label cap", theme, lang);
      } catch (error) {
        console.error("FAIL 8-peer 390 label cap", theme, lang, errors, error);
        process.exitCode = 1;
        throw error;
      } finally {
        await page.close();
      }
    }
  }

  // Default OFF: zero WebSocket attempts in both languages and viewports.
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const lang of ["en", "ko"]) {
      const h = createHarness({
        settings: allowedSettings({ deployment_enabled: false }),
      });
      h.snapshotParticipants = [peerParticipant()];
      const { page, errors } = await preparePage(browser, {
        width,
        height,
        theme: "light",
        lang,
        h,
        label: `off-${width}-${lang}`,
      });
      try {
        await gotoNote(page);
        await waitFor(() => h.settingsGets.length >= 1, "default-OFF settings GET");
        const expected = localizedStatus(lang, "statusOff");
        await page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          expected,
        );
        await page.waitForTimeout(120);
        assert.equal(h.connections.length, 0);
        assert.equal(h.frames.length, 0);
        assert.equal(await page.locator(".awareness-presence-label").count(), 0);
        assert.deepEqual(errors, []);
        console.log("PASS default-OFF", width, lang);
      } catch (error) {
        console.error("FAIL default-OFF", width, lang, errors, error);
        process.exitCode = 1;
        throw error;
      } finally {
        await page.close();
      }
    }
  }

  // Connecting/live/disconnected labels and transient reconnect with settings refresh.
  {
    const h = createHarness();
    h.autoSnapshot = false;
    h.snapshotParticipants = [peerParticipant()];
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label: "states",
    });
    try {
      await gotoNote(page);
      await waitFor(() => h.connections.length === 1, "connecting state connection");
      const first = h.connections[0];
      await page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("data-awareness-status") ===
            "connecting" &&
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
        localizedStatus("en", "statusConnecting"),
      );
      sendSnapshot(first);
      await waitForLiveOverlay(page, "en");
      await first.route.close();
      await page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("data-awareness-status") ===
            "disconnected" &&
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
        localizedStatus("en", "statusDisconnected"),
      );
      await waitFor(() => h.connections.length === 2, "reconnect after transient close");
      const second = h.connections[1];
      assert.equal(second.url, first.url);
      assert.deepEqual(second.protocols, ["graphstead-awareness-v1"]);
      sendSnapshot(second, h.snapshotParticipants, { seq: 1 });
      await waitForLiveOverlay(page, "en");
      assert.deepEqual(errors, []);
      console.log("PASS connection states and reconnect");
    } catch (error) {
      console.error("FAIL connection states", errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // Loopback ws:// fixture proves the explicit loopback allowance and protocol.
  {
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label: "loopback",
    });
    try {
      await gotoNote(page, NOTE_A, WORKSPACE, "http://127.0.0.1:4319");
      await waitFor(() => h.connections.length === 1, "loopback ws connection");
      const conn = h.connections[0];
      assert.equal(
        conn.url,
        `ws://127.0.0.1:4319/api/notes/${NOTE_A}/awareness/ws?workspace=${WORKSPACE}`,
      );
      assert.deepEqual(conn.protocols, ["graphstead-awareness-v1"]);
      await waitForLiveOverlay(page, "en");
      assert.deepEqual(errors, []);
      console.log("PASS loopback ws");
    } catch (error) {
      console.error("FAIL loopback ws", errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // Viewer, read-only note and other-workspace note must never open awareness WS.
  for (const scenario of [
    { label: "viewer", role: "viewer", write: true, noteId: NOTE_A },
    { label: "read-only", role: "editor", write: false, noteId: NOTE_A },
    { label: "other-workspace", role: "editor", write: true, noteId: SHARED_NOTE },
  ]) {
    const h = createHarness({ role: scenario.role, write: scenario.write });
    h.snapshotParticipants = [peerParticipant()];
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label: `isolation-${scenario.label}`,
    });
    try {
      await gotoNote(page, scenario.noteId);
      await waitFor(() => h.settingsGets.length >= 1, `${scenario.label} settings GET`);
      await page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOff"),
      );
      await page.waitForTimeout(120);
      assert.equal(h.connections.length, 0, `${scenario.label} opened awareness WS`);
      assert.equal(await page.locator(".awareness-presence-label").count(), 0);
      assert.deepEqual(errors, []);
      console.log("PASS isolation", scenario.label);
    } catch (error) {
      console.error("FAIL isolation", scenario.label, errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // Note switch A -> B: no stale A participants on B first render.
  {
    const h = createHarness();
    h.autoSnapshot = false;
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label: "note-switch",
    });
    try {
      await gotoNote(page, NOTE_A);
      await waitFor(() => h.connections.length === 1, "note A connection");
      const connA = h.connections[0];
      sendSnapshot(connA, [peerParticipant({ display_name: "Peer A" })]);
      await waitForLiveOverlay(page, "en", "Peer A");

      await openSidebarNote(page, 1440, "Synthetic page B");
      await waitFor(
        () =>
          h.connections.length === 2 &&
          h.connections[1].noteId === NOTE_B &&
          h.connections[1].workspaceId === WORKSPACE,
        "note B connection",
      );
      const connB = h.connections[1];
      await page.waitForFunction(
        ({ peer }) => {
          const overlay = document.querySelector('[data-awareness-overlay="true"]');
          if (!overlay) return false;
          const labels = [...overlay.querySelectorAll(".awareness-presence-label")];
          return (
            overlay.getAttribute("data-awareness-status") === "connecting" &&
            labels.length === 0 &&
            !(overlay.textContent || "").includes(peer)
          );
        },
        { peer: "Peer A" },
      );
      assert.equal(connA.closed, true);
      sendSnapshot(connB, [peerParticipant({ display_name: "Peer B" })], { seq: 1 });
      await waitForLiveOverlay(page, "en", "Peer B");
      const labelsText = await page.locator(".awareness-presence-label").allInnerTexts();
      assert.equal(labelsText.some((text) => text.includes("Peer A")), false);
      assert.deepEqual(errors, []);
      console.log("PASS note switch isolation");
    } catch (error) {
      console.error("FAIL note switch isolation", errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // P2-3: focus revalidation suspends sends and clears presence until GET confirms.
  {
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const label = "focus-revalidate";
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label,
    });
    try {
      await gotoNote(page);
      await waitFor(() => h.connections.length === 1, "focus revalidate connection");
      await waitForLiveOverlay(page, "en");
      const conn = h.connections[0];
      await waitFor(
        () =>
          conn.messages.some(
            (frame) => frame.type === "awareness" && frame.state === "active",
          ),
        "focus revalidate initial active frame",
      );
      let heldEntry = null;
      let releaseFocus;
      const focusGate = new Promise((resolve) => {
        releaseFocus = resolve;
      });
      h.getGates.set(label, (entry) => {
        if (heldEntry) return null;
        heldEntry = entry;
        return focusGate;
      });
      const focusAt = Date.now();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await waitFor(() => heldEntry !== null, "focus GET held");
      await page.waitForFunction(() => {
        const overlay = document.querySelector('[data-awareness-overlay="true"]');
        return (
          overlay?.getAttribute("data-awareness-status") === "disabled" &&
          overlay.querySelectorAll(".awareness-presence-label").length === 0
        );
      });
      await waitFor(() => conn.closed, "socket closed during focus revalidation");
      await page.waitForTimeout(10800);
      const activeDuring = h.frames.filter(
        ({ conn: source, frame, at }) =>
          source === conn &&
          at >= focusAt &&
          frame.type === "awareness" &&
          frame.state === "active",
      );
      assert.equal(activeDuring.length, 0, "heartbeat sent during pending focus refresh");
      assert.equal(await page.locator(".awareness-presence-label").count(), 0);
      assert.equal(h.connections.length, 1);
      releaseFocus();
      h.getGates.delete(label);
      await waitFor(() => h.connections.length === 2, "reconnect after focus GET");
      await waitForLiveOverlay(page, "en");
      assert.deepEqual(errors, []);
      console.log("PASS focus revalidation suspends presence");
    } catch (error) {
      console.error("FAIL focus revalidation", errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // P2-4: a superseded older reconnect GET must not disable a newer allowed read
  // or revive a newer denied scope.
  for (const newerDenied of [false, true]) {
    const label = `reconnect-overlap-${newerDenied ? "denied" : "allowed"}`;
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const { page, errors } = await preparePage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      h,
      label,
    });
    try {
      await gotoNote(page);
      await waitFor(() => h.connections.length === 1, `${label} initial connection`);
      await waitForLiveOverlay(page, "en");
      const first = h.connections[0];
      let heldEntry = null;
      let releaseOlder;
      const olderGate = new Promise((resolve) => {
        releaseOlder = resolve;
      });
      let armGate = true;
      h.getGates.set(label, (entry) => {
        if (!armGate) return null;
        armGate = false;
        heldEntry = entry;
        return olderGate;
      });
      await first.route.close();
      await waitFor(() => heldEntry !== null, `${label} held reconnect GET`);
      if (newerDenied) h.settings = allowedSettings({ opt_out: true });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      if (newerDenied) {
        await page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          localizedStatus("en", "statusOptOut"),
        );
        assert.equal(h.connections.length, 1, `${label} denied focus opened a socket`);
      } else {
        await waitFor(
          () => h.connections.length === 2,
          `${label} newer allowed focus reconnected`,
        );
        await waitForLiveOverlay(page, "en");
      }
      // Simulate the delayed older response body still carrying allowed consent.
      h.settings = allowedSettings();
      releaseOlder();
      await page.waitForTimeout(180);
      if (newerDenied) {
        await page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          localizedStatus("en", "statusOptOut"),
        );
        assert.equal(h.connections.length, 1, `${label} revived denied scope`);
        assert.equal(await page.locator(".awareness-presence-label").count(), 0);
      } else {
        assert.equal(h.connections.length, 2, `${label} added a duplicate socket`);
        await waitForLiveOverlay(page, "en");
        await page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          localizedStatus("en", "statusLive"),
        );
      }
      assert.deepEqual(errors, []);
      console.log("PASS reconnect overlap", newerDenied ? "newer denied" : "newer allowed");
    } catch (error) {
      console.error("FAIL reconnect overlap", label, errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await page.close();
    }
  }

  // R2 P1: stale opt-in 200 after commit cannot override a newer confirmed opt-out.
  {
    const context = await browser.newContext({
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const h = createHarness({ settings: allowedSettings({ opt_out: true }) });
    h.snapshotParticipants = [peerParticipant()];
    const tabA = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "stale-A",
      context,
    });
    const tabB = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "stale-B",
      context,
    });
    try {
      await gotoNote(tabA.page, NOTE_A);
      await waitFor(
        () =>
          h.settingsGets.some(
            (entry) => entry.label === "stale-A" && entry.resolvedAt !== undefined,
          ),
        "tab A initial settings GET",
      );
      const aGetsInitial = h.settingsGets.filter((entry) => entry.label === "stale-A").length;
      await tabA.page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOptOut"),
      );
      const sectionA = await openAwarenessSettings(tabA.page, 1440, "en");
      const toggleA = sectionA.locator('[data-awareness-toggle="true"]');
      assert.equal(await toggleA.getAttribute("aria-checked"), "false");
      await toggleA.click();
      assert.equal(await toggleA.getAttribute("aria-checked"), "true");

      let releasePut;
      const putGate = new Promise((resolve) => {
        releasePut = resolve;
      });
      h.putGates.set("stale-A", putGate);
      const responsePromise = tabA.page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/settings/awareness") &&
          response.request().method() === "PUT",
      );
      await sectionA.locator('button[type="submit"]').click();
      await waitFor(
        () =>
          h.putRequests.some(
            (entry) => entry.label === "stale-A" && entry.body.opt_out === false,
          ),
        "tab A opt-in commit before response hold",
      );
      assert.equal(h.settings.opt_out, false);
      for (let attempt = 0; attempt < 3; attempt++) {
        const dialog = tabA.page.locator(".settings-dialog, .settings-dlg").first();
        if (!(await dialog.isVisible().catch(() => false))) break;
        await tabA.page.keyboard.press("Escape");
        await tabA.page.waitForTimeout(30);
      }
      await tabA.page.locator(".settings-dialog, .settings-dlg").first().waitFor({
        state: "hidden",
      });
      await tabA.page.waitForFunction(() => !document.querySelector(".awareness-settings"));

      // Tab B reads the committed opt-in and connects.
      await gotoNote(tabB.page, NOTE_A);
      await waitFor(
        () => h.connections.some((conn) => conn.label === "stale-B"),
        "tab B enabled connection",
      );
      await waitForLiveOverlay(tabB.page, "en");
      assert.equal(
        h.connections.filter((conn) => conn.label === "stale-A").length,
        0,
        "tab A connected while its opt-in response was still held",
      );

      const sectionB = await openAwarenessSettings(tabB.page, 1440, "en");
      const toggleB = sectionB.locator('[data-awareness-toggle="true"]');
      assert.equal(await toggleB.getAttribute("aria-checked"), "true");
      await toggleB.click();
      assert.equal(await toggleB.getAttribute("aria-checked"), "false");
      await Promise.all([
        tabB.page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/settings/awareness") &&
            response.request().method() === "PUT",
        ),
        sectionB.locator('button[type="submit"]').click(),
      ]);
      assert.equal(h.settings.opt_out, true);
      assert.deepEqual(h.puts.at(-1), { opt_out: true });
      await waitFor(
        () =>
          h.connections
            .filter((conn) => conn.label === "stale-B")
            .every((conn) => conn.closed),
        "tab B socket closed on opt-out",
      );
      await waitFor(() => {
        const aGets = h.settingsGets.filter((entry) => entry.label === "stale-A");
        return aGets.length > aGetsInitial && aGets.at(-1).resolvedAt !== undefined;
      }, "tab A invalidation GET opt_out:true");
      await tabA.page.waitForTimeout(60);
      const bGetsBeforeRelease = h.settingsGets.filter(
        (entry) => entry.label === "stale-B",
      ).length;

      // Release the stale committed opt-in 200 response with opt_out:false.
      const staleReleaseAt = Date.now();
      releasePut();
      const staleResponse = await responsePromise;
      assert.equal((await staleResponse.json()).opt_out, false);
      await waitFor(
        () =>
          h.settingsGets.filter((entry) => entry.label === "stale-A").length >=
          aGetsInitial + 2,
        "fresh authoritative GET after superseded opt-in response",
      );
      await tabA.page.waitForTimeout(300);
      assert.equal(h.settings.opt_out, true);
      await tabA.page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOptOut"),
      );
      assert.equal(await tabA.page.locator(".awareness-presence-label").count(), 0);
      const aConnections = h.connections.filter((conn) => conn.label === "stale-A");
      assert.equal(aConnections.length, 0, "stale opt-in opened socket in tab A");
      const aActiveFrames = h.frames.filter(
        ({ conn, frame, at }) =>
          conn.label === "stale-A" &&
          at >= staleReleaseAt &&
          frame.type === "awareness" &&
          frame.state === "active",
      );
      assert.equal(aActiveFrames.length, 0, "stale opt-in sent active frame in tab A");
      assert.equal(
        h.settingsGets.filter((entry) => entry.label === "stale-B").length,
        bGetsBeforeRelease,
        "stale opt-in broadcast to tab B",
      );

      // A real fresh re-enable in tab B lets tab A connect and publish normally.
      await toggleB.click();
      assert.equal(await toggleB.getAttribute("aria-checked"), "true");
      const reEnableAt = Date.now();
      await Promise.all([
        tabB.page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/settings/awareness") &&
            response.request().method() === "PUT",
        ),
        sectionB.locator('button[type="submit"]').click(),
      ]);
      assert.equal(h.settings.opt_out, false);
      await waitFor(
        () => h.connections.some((conn) => conn.label === "stale-A"),
        "tab A reconnect after fresh re-enable",
      );
      const aConn = h.connections.find((conn) => conn.label === "stale-A");
      await waitFor(
        () =>
          aConn.messages.some(
            (frame) =>
              frame.type === "awareness" &&
              frame.state === "active" &&
              frame.display_name === OWNER_CHOSEN,
          ),
        "tab A active frame after fresh re-enable",
      );
      await waitForLiveOverlay(tabA.page, "en");
      assert.ok(reEnableAt > 0);
      assert.deepEqual(tabA.errors, []);
      assert.deepEqual(tabB.errors, []);
      console.log("PASS stale opt-in response cannot override newer opt-out");
    } catch (error) {
      console.error("FAIL stale opt-in response", tabA.errors, tabB.errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await tabA.page.close();
      await tabB.page.close();
      await context.close();
    }
  }

  // P1-2: closing Settings while opt-out PUT is in flight still commits state,
  // broadcasts invalidation, wipes peers and never emits a later heartbeat.
  for (const focusDuringSave of [false, true]) {
    const context = await browser.newContext({
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const tabA = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "unmount-A",
      context,
    });
    const tabB = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "unmount-B",
      context,
    });
    try {
      await gotoNote(tabA.page, NOTE_A);
      await gotoNote(tabB.page, NOTE_A);
      await waitFor(
        () =>
          h.connections.some((conn) => conn.label === "unmount-A") &&
          h.connections.some((conn) => conn.label === "unmount-B"),
        "unmount tabs connected",
      );
      await waitForLiveOverlay(tabA.page, "en");
      await waitForLiveOverlay(tabB.page, "en");
      const initialConnections = h.connections.length;
      const bGetsBefore = h.settingsGets.filter((entry) => entry.label === "unmount-B").length;
      await tabA.page.evaluate(() => {
        window.invalidations = [];
        const post = BroadcastChannel.prototype.postMessage;
        BroadcastChannel.prototype.postMessage = function (message) {
          if (this.name === "graphstead-awareness-preference-v1") window.invalidations.push(message);
          return post.call(this, message);
        };
      });
      const section = await openAwarenessSettings(tabA.page, 1440, "en");
      const toggle = section.locator('[data-awareness-toggle="true"]');
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-checked"), "false");

      let releasePut;
      const putGate = new Promise((resolve) => {
        releasePut = resolve;
      });
      h.putGates.set("unmount-A", putGate);
      const responsePromise = tabA.page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/settings/awareness") &&
          response.request().method() === "PUT",
      );
      await section.locator('button[type="submit"]').click();
      await waitFor(
        () => h.putRequests.some((entry) => entry.label === "unmount-A"),
        "held opt-out PUT request",
      );
      for (let attempt = 0; attempt < 3; attempt++) {
        const dialog = tabA.page.locator(".settings-dialog, .settings-dlg").first();
        if (!(await dialog.isVisible().catch(() => false))) break;
        await tabA.page.keyboard.press("Escape");
        await tabA.page.waitForTimeout(30);
      }
      await tabA.page.locator(".settings-dialog, .settings-dlg").first().waitFor({
        state: "hidden",
      });
      await tabA.page.waitForFunction(() => !document.querySelector(".awareness-settings"));

      if (focusDuringSave) {
        const focusRead = tabA.page.waitForResponse(
          (response) => response.url().endsWith("/api/settings/awareness") &&
            response.request().method() === "GET",
        );
        await tabA.page.evaluate(() => window.dispatchEvent(new Event("focus")));
        assert.equal((await (await focusRead).json()).opt_out, true);
        await tabA.page.waitForFunction(
          (aria) => document.querySelector("[data-awareness-overlay]")?.getAttribute("aria-label") === aria,
          localizedStatus("en", "statusOptOut"),
        );
        await waitForLiveOverlay(tabB.page, "en");
      }
      const optOutAt = Date.now();
      releasePut();
      assert.equal((await (await responsePromise).json()).opt_out, true);
      assert.equal(h.settings.opt_out, true);
      assert.deepEqual(h.puts.at(-1), { opt_out: true });
      await tabA.page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOptOut"),
      );
      await tabB.page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOptOut"),
      );
      await waitFor(
        async () =>
          (await tabA.page.locator(".awareness-presence-label").count()) === 0 &&
          (await tabB.page.locator(".awareness-presence-label").count()) === 0,
        "peers wiped after closed-Settings save",
      );
      await waitFor(
        () =>
          h.settingsGets.filter((entry) => entry.label === "unmount-B").length > bGetsBefore,
        "BroadcastChannel invalidation triggered tab B refresh",
      );
      await waitFor(
        () =>
          h.connections
            .filter((conn) => conn.label === "unmount-A" || conn.label === "unmount-B")
            .every((conn) => conn.closed),
        "both sockets closed after closed-Settings save",
      );
      await tabA.page.waitForTimeout(10800);
      const activeAfterSave = h.frames.filter(
        ({ conn, frame, at }) =>
          (conn.label === "unmount-A" || conn.label === "unmount-B") &&
          at >= optOutAt &&
          frame.type === "awareness" &&
          frame.state === "active",
      );
      assert.equal(activeAfterSave.length, 0, "active frame sent after closed-Settings save");
      assert.deepEqual(await tabA.page.evaluate(() => window.invalidations), [
        { type: "awareness_preference_changed" },
      ]);
      assert.equal(h.connections.length, initialConnections);
      assert.deepEqual(tabA.errors, []);
      assert.deepEqual(tabB.errors, []);
      console.log("PASS closed-Settings opt-out commit and invalidation", { focusDuringSave });
    } catch (error) {
      console.error("FAIL closed-Settings opt-out", tabA.errors, tabB.errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await tabA.page.close();
      await tabB.page.close();
      await context.close();
    }
  }

  // Cross-tab opt-out via preference-only BroadcastChannel invalidation, then re-enable.
  {
    const context = await browser.newContext({
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const h = createHarness();
    h.snapshotParticipants = [peerParticipant()];
    const tabA = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "optout-A",
      context,
    });
    const tabB = await preparePage(browser, {
      theme: "light",
      lang: "en",
      h,
      label: "optout-B",
      context,
    });
    try {
      await gotoNote(tabA.page, NOTE_A);
      await gotoNote(tabB.page, NOTE_A);
      await waitFor(
        () =>
          h.connections.some((conn) => conn.label === "optout-A") &&
          h.connections.some((conn) => conn.label === "optout-B"),
        "both tabs connected",
      );
      await waitForLiveOverlay(tabA.page, "en");
      await waitForLiveOverlay(tabB.page, "en");
      const bConnectionsBefore = h.connections.filter((conn) => conn.label === "optout-B");
      assert.equal(bConnectionsBefore.length, 1);
      const bConn = bConnectionsBefore[0];
      await waitFor(
        () =>
          bConn.messages.some(
            (frame) => frame.type === "awareness" && frame.state === "active",
          ),
        "tab B initial active frame",
      );

      const section = await openAwarenessSettings(tabA.page, 1440, "en");
      const toggle = section.locator('[data-awareness-toggle="true"]');
      assert.equal(await toggle.getAttribute("aria-checked"), "true");

      let releaseGate;
      const gate = new Promise((resolve) => {
        releaseGate = resolve;
      });
      h.getGates.set("optout-B", gate);
      try {
        await toggle.click();
        assert.equal(await toggle.getAttribute("aria-checked"), "false");
        await Promise.all([
          tabA.page.waitForResponse(
            (response) =>
              response.url().endsWith("/api/settings/awareness") &&
              response.request().method() === "PUT",
          ),
          section.locator('button[type="submit"]').click(),
        ]);
        assert.equal(h.settings.opt_out, true);
        assert.deepEqual(h.puts.at(-1), { opt_out: true });
        const optOutAt = Date.now();

        // BroadcastChannel invalidation wipes tab B immediately, before its gated GET returns.
        await waitFor(() => bConn.closed, "tab B socket closed on opt-out");
        await waitFor(
          async () =>
            (await tabB.page.locator(".awareness-presence-label").count()) === 0,
          "tab B overlay wiped on opt-out",
        );
        await tabB.page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          localizedStatus("en", "statusOff"),
        );
        await tabA.page.waitForFunction(
          (aria) =>
            document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
            aria,
          localizedStatus("en", "statusOptOut"),
        );
        assert.equal(
          h.settingsGets.some((entry) => entry.label === "optout-B" && entry.at >= optOutAt),
          true,
          "tab B refreshes shared settings after preference invalidation",
        );
        await tabB.page.waitForTimeout(180);
        assert.equal(
          h.connections.filter((conn) => conn.label === "optout-B").length,
          1,
          "tab B must not reconnect while opted out",
        );
        const framesDuringOptOut = h.frames.filter(
          ({ conn, at }) => conn.label === "optout-B" && at >= optOutAt,
        );
        assert.equal(framesDuringOptOut.length, 0, "tab B sent frames while opted out");
      } finally {
        releaseGate();
        h.getGates.delete("optout-B");
      }

      await tabB.page.waitForFunction(
        (aria) =>
          document.querySelector('[data-awareness-overlay="true"]')?.getAttribute("aria-label") ===
          aria,
        localizedStatus("en", "statusOptOut"),
      );
      assert.equal(
        h.connections.filter((conn) => conn.label === "optout-B").length,
        1,
        "tab B stays disconnected after opt-out refresh",
      );

      // Re-enable in tab A; tab B re-reads settings and reconnects.
      const reEnableAt = Date.now();
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      await Promise.all([
        tabA.page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/settings/awareness") &&
            response.request().method() === "PUT",
        ),
        section.locator('button[type="submit"]').click(),
      ]);
      assert.equal(h.settings.opt_out, false);
      assert.deepEqual(h.puts.at(-1), { opt_out: false });
      await waitFor(
        () => h.connections.filter((conn) => conn.label === "optout-B").length === 2,
        "tab B reconnect after re-enable",
      );
      const bReconnect = h.connections.filter((conn) => conn.label === "optout-B")[1];
      assert.equal(
        bReconnect.url,
        `wss://example.invalid/api/notes/${NOTE_A}/awareness/ws?workspace=${WORKSPACE}`,
      );
      await waitForLiveOverlay(tabB.page, "en");
      await waitFor(
        () =>
          bReconnect.messages.some(
            (frame) =>
              frame.type === "awareness" &&
              frame.state === "active" &&
              frame.display_name === OWNER_CHOSEN,
          ),
        "tab B active frame after re-enable",
      );
      assert.ok(reEnableAt > 0);
      assert.deepEqual(tabA.errors, []);
      assert.deepEqual(tabB.errors, []);
      console.log("PASS cross-tab opt-out and re-enable");
    } catch (error) {
      console.error("FAIL cross-tab opt-out", tabA.errors, tabB.errors, error);
      process.exitCode = 1;
      throw error;
    } finally {
      await tabA.page.close();
      await tabB.page.close();
      await context.close();
    }
  }
} finally {
  await browser.close();
}
