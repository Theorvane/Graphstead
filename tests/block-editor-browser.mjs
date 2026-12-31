/** Real workspace fixture + real Chromium: unified inline block editing contract.
 * Install playwright-core externally, then set GRAPHSTEAD_PLAYWRIGHT_MODULE to
 * its ESM entry and GRAPHSTEAD_CHROMIUM to a local Chromium executable.
 * The injected API is a deterministic fixture; real-service persistence is
 * covered separately by block-craft-browser.mjs against a disposable receipt.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const frontend = fileURLToPath(new URL("../frontend/", import.meta.url));

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { App as Workspace } from "./presentation/workspace";
import "./presentation/block-editor.css";

const params = new URLSearchParams(location.search);
const STORAGE = "graphstead-inline-fixture-v1";
if (params.has("fresh")) { try { sessionStorage.removeItem(STORAGE); } catch {} }
const initial = [
  {
    id: "alpha", workspace_id: "w", title: "Field notes", rev: 1, indexed: 1,
    updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "",
    body: "# Field notes\n\nParagraph with **bold**, *italic*, and \u0060inline code\u0060.\n\n- bullet item\n\n1. ordered item\n\n- [ ] todo item\n\n> quoted line\n\n\u0060\u0060\u0060javascript\nconst value = 1;\n\u0060\u0060\u0060\n\n| Focus | Next |\n| --- | --- |\n| Editor | Inline |\n\n---\n\n[[Synthetic target|Caf\u00e9]]\n\n> [!NOTE]\n> Preserved callout"
  },
  { id: "blank", workspace_id: "w", title: "Blank", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "" },
  {
    id: "mixed", workspace_id: "w", title: "Mixed", rev: 1, indexed: 1,
    updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "",
    body: "\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Title\r\n\r\nBody text\r\n\r\n[[Synthetic target|Caf\u00e9]]\r\n\r\n> [!NOTE]\r\n> Raw callout\r\n"
  },
  { id: "rawonly", workspace_id: "w", title: "Raw only", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "[[x]]" },
  { id: "html", workspace_id: "w", title: "Raw HTML", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "<script>window.__rawPwned = true</script>\n\nBody" },
  { id: "rowseam", workspace_id: "w", title: "Row move", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "First.\n\nSecond.\n\nThird." },
  { id: "rowinsert", workspace_id: "w", title: "Row insert", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "First paragraph.\n\n" },
  { id: "rowpending", workspace_id: "w", title: "Row pending", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "First paragraph." },
  { id: "rowseamlossless", workspace_id: "w", title: "Row seam", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "\ufeffFirst Cafe\u0301.\r\n\r\nSecond.\r\n\r\n[[Third|\ubcc4]]\r\n" },
  { id: "rowselect", workspace_id: "w", title: "Row select", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "First paragraph.\n\nSecond paragraph." },
  { id: "rowlinks", workspace_id: "w", title: "Row links", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "Passage tail" },
  { id: "linkescape", workspace_id: "w", title: "Target [draft]", rev: 1, indexed: 1, updated: "2026-12-29T00:00:00Z", parent_id: null, restricted: false, icon: "", cover: "", body: "" }
];
let saved = null;
try { saved = JSON.parse(sessionStorage.getItem(STORAGE) || "null"); } catch {}
const notes = saved && Array.isArray(saved.notes) ? saved.notes : initial;
const pending = [];
window.fixture = {
  notes, pending, calls: [], savedEdits: 0, writePuts: 0,
  holdPermissions: false, pendingPermissions: [], permissionOverride: null,
  role: params.get("role") || "owner",
  authenticated: params.get("auth") !== "0",
  write: params.get("write") !== "0",
  admin: params.get("admin") === "1",
  permStatus: 0,
  setWrite(value) { this.write = Boolean(value); window.dispatchEvent(new Event("focus")); },
  setPermStatus(value) { this.permStatus = value; window.dispatchEvent(new Event("focus")); },
  setPermissionOverride(value) { this.permissionOverride = value; window.dispatchEvent(new Event("focus")); },
  persist() { try { sessionStorage.setItem(STORAGE, JSON.stringify({ notes })); } catch {} },
  body(id) { return notes.find(n => n.id === id)?.body; }
};
const navPrefs = {
  rev: 0, updated_at: null, pinned_note_ids: [], recent_note_ids: [], recent_enabled: true,
  section_order: ["favorites", "recent", "shared", "collections", "pages"],
  section_hidden: [], section_collapsed: [], landing_note_id: null
};
function esc(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function preview(value) {
  if (value.includes("[[")) return '<p><a href="/?title=Synthetic%20target">' + esc(value) + "</a></p>";
  if (value.includes("[!")) return '<div class="callout"><p>' + esc(value) + "</p></div>";
  return "<pre>" + esc(value) + "</pre>";
}
const api = (path, options) => {
  const method = options?.method || "GET";
  window.fixture.calls.push({ path, method });
  if (path === "/session") {
    if (!window.fixture.authenticated) return Promise.resolve({ csrf: null, user: null, workspace_id: null, role: null });
    return Promise.resolve({
      csrf: "fixture", user: { id: "u", username: "u", display_name: "Synthetic", is_admin: false },
      workspace_id: "w", role: window.fixture.role
    });
  }
  if (path === "/workspaces") return Promise.resolve([{ id: "w", name: "Fixture", role: window.fixture.role }]);
  if (path === "/notes") return Promise.resolve(notes.map(({ body, ...summary }) => summary));
  if (path === "/status") return Promise.resolve({ jobs: [], indexed: notes.length, total: notes.length, embedding: "synthetic", revision: "isolated" });
  if (path === "/organization/settings") return Promise.resolve({ enabled: false, rev: 1 });
  if (path === "/jev/settings") return Promise.resolve({ enabled: false, rev: 1, configured: false, sources: [] });
  if (["/shared-notes", "/plugins/installed"].includes(path)) return Promise.resolve([]);
  if (path === "/properties" || path.startsWith("/properties?")) return Promise.resolve([]);
  if (path === "/collections" || path.startsWith("/collections?")) return Promise.resolve({ collections: [], has_more: false, next_offset: null });
  if (/^\/notes\/[^/]+\/properties$/.test(path)) {
    const nid = path.split("/")[2];
    return Promise.resolve({ note_id: nid, properties_rev: 0, properties: {}, definitions: [], collections: [] });
  }
  if (path === "/agent/settings") return Promise.resolve({ enabled: false, provider_id: null, config_id: null, base_url: "", model: "", has_api_key: false, reasoning_effort: null, providers: [] });
  if (path === "/agent/models") return Promise.resolve({ config_id: null, groups: [] });
  if (path === "/setup/status") return Promise.resolve({ enabled: false });
  if (path === "/workspace/me/navigation") {
    if (method === "PUT") {
      const body = options.body || {};
      for (const [key, value] of Object.entries(body)) {
        if (key !== "expected_rev") navPrefs[key] = value;
      }
      navPrefs.rev += 1;
      navPrefs.updated_at = new Date().toISOString();
    }
    return Promise.resolve({ ...navPrefs });
  }
  if (path === "/graph") return Promise.resolve({ nodes: notes.map(({ id, title }) => ({ id, title })), edges: [] });
  if (path.startsWith("/backlinks/")) return Promise.resolve([]);
  if (path.endsWith("/annotations")) return Promise.resolve({ manual: { rev: 1, tags: [], categories: [], related: [], suppressions: {} }, derived: null, related: [] });
  if (path === "/preview") return Promise.resolve({ html: "<p>preview</p>" });
  if (path === "/preview-blocks") return Promise.resolve({ html: options.body.blocks.map(preview) });
  if (path.endsWith("/permissions")) {
    const id = path.split("/")[2];
    if (window.fixture.permStatus) return Promise.reject(Object.assign(new Error("Denied"), { status: window.fixture.permStatus }));
    if (window.fixture.permissionOverride) return Promise.resolve(window.fixture.permissionOverride);
    if (window.fixture.holdPermissions) {
      return new Promise((resolve, reject) => {
        const entry = {
          write: window.fixture.write,
          signal: options?.signal,
          resolve: () => resolve({ id, read: true, write: entry.write, admin: window.fixture.admin, restricted: false, parent_id: null, grants: [] }),
          reject: (status) => reject(Object.assign(new Error("Denied"), { status }))
        };
        window.fixture.pendingPermissions.push(entry);
      });
    }
    return Promise.resolve({ id, read: true, write: window.fixture.write, admin: window.fixture.admin, restricted: false, parent_id: null, grants: [] });
  }
  if (path.endsWith("/knowledge")) return Promise.resolve({ revision: 1, indexed: 1, state: "ready", chunks: 0, derived: { enabled: false }, projection: null, max_attempts: 6 });
  if (path.endsWith("/shares") || path.endsWith("/share-links") || path === "/workspace/share-links") return Promise.resolve([]);
  if (/^\/notes\/[^/]+$/.test(path) && method === "PUT") {
    window.fixture.writePuts += 1;
    const id = path.slice(7);
    const note = notes.find(n => n.id === id);
    if (!note) return Promise.reject(Object.assign(new Error("Not found"), { status: 404 }));
    note.title = options.body.title;
    note.body = options.body.body;
    note.rev += 1;
    note.indexed = note.rev;
    window.fixture.savedEdits += 1;
    window.fixture.persist();
    return Promise.resolve({ id: note.id, workspace_id: "w", rev: note.rev, indexed: note.rev, updated: note.updated, body: note.body, title: note.title });
  }
  if (/^\/notes\/[^/]+$/.test(path) && method === "GET") {
    const id = path.slice(7);
    const note = notes.find(n => n.id === id);
    if (!note) return Promise.reject(Object.assign(new Error("Not found"), { status: 404 }));
    return Promise.resolve({ ...note });
  }
  return Promise.reject(new Error("Unexpected fixture route " + method + " " + path));
};
createRoot(document.getElementById("root")).render(<Workspace createClient={() => api} />);
`;

const bundle = await build({
  stdin: {
    contents: fixtureSource,
    resolveDir: frontend,
    loader: "tsx",
  },
  bundle: true,
  write: false,
  outdir: "/bundle",
  entryNames: "editor",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
});
const assets = new Map(bundle.outputFiles.map((file) => [file.path.split("/").at(-1), file.contents]));
assets.set("design-icons.js", readFileSync(root + "app/static/design-icons.js"));
for (const name of [
  "tokens.css",
  "themes.css",
  "components.css",
  "workspace.css",
  "workspace-shell.css",
  "workspace-calm.css",
  "workspace-patterns.css",
  "properties.css",
  "collections.css",
  "design-system.css",
]) {
  assets.set(name, readFileSync(root + "app/static/" + name));
}
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const name = url.pathname.slice(1);
  if (!name) {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="style-nonce" content="fixture-nonce">' +
        '<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/themes.css"><link rel="stylesheet" href="/components.css">' +
        '<link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/workspace-shell.css"><link rel="stylesheet" href="/workspace-calm.css">' +
        '<link rel="stylesheet" href="/workspace-patterns.css"><link rel="stylesheet" href="/properties.css"><link rel="stylesheet" href="/collections.css"><link rel="stylesheet" href="/design-system.css"><link rel="stylesheet" href="/editor.css">' +
        '<div id="root"></div><script src="/design-icons.js"></script><script type="module" src="/editor.js"></script>',
    );
  } else if (assets.has(name)) {
    response.setHeader("Content-Type", name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
    response.end(assets.get(name));
  } else if (name === "api/collections") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ collections: [], has_more: false, next_offset: null }));
  } else response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let browser;
let checks = 0;
const failures = [];
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.GRAPHSTEAD_CHROMIUM,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource"))
      failures.push(message.text());
  });
  await page.addInitScript(() => {
    try {
      localStorage.setItem("graphstead-lang", "en");
    } catch {}
  });
  const check = (name, condition) => {
    assert.ok(condition, name);
    checks++;
    console.log(`PASS ${name}`);
  };
  const read = (expression) => page.evaluate(expression);
  const raw = () => page.evaluate(() => window.wikiFlushBlock?.() ?? "");
  const editor = () => page.locator('#blocks [contenteditable="true"]').first();
  const visibleMenu = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".milkdown-slash-menu")].some(
        (node) =>
          node.getClientRects().length &&
          getComputedStyle(node).visibility !== "hidden" &&
          getComputedStyle(node).display !== "none",
      ),
    );
  async function openFresh(noteId, extra = "", editable = true) {
    await page.goto(`${origin}/?fresh=1&workspace=w&note=${noteId}${extra}`);
    await page.waitForSelector("#app, .login-pane");
    if (noteId && editable && !extra.includes("auth=0")) {
      await page.waitForSelector("#blocks");
      await page.waitForFunction(
        () =>
          !document.querySelector("#blocks")?.dataset.readonly &&
          [...document.querySelectorAll("#blocks .rich-segment")].length > 0 &&
          [...document.querySelectorAll("#blocks .rich-segment")].every(
            (node) => node.querySelector('[contenteditable="true"]'),
          ),
      );
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.waitForTimeout(180);
    }
  }
  async function reloadNote(noteId) {
    await page.goto(`${origin}/?workspace=w&note=${noteId}`);
    await page.waitForSelector("#blocks");
    await page.waitForFunction(() =>
      [...document.querySelectorAll("#blocks .rich-segment")].every(
        (node) => node.querySelector('[contenteditable="true"]'),
      ),
    );
  }
  async function openLegacy(noteId) {
    await page.evaluate(() => localStorage.setItem("graphstead-editor-surface-v1", "legacy-rows"));
    await page.goto(`${origin}/?fresh=1&workspace=w&note=${noteId}`);
    await page.waitForSelector("#blocks .blk");
    await page.waitForFunction(() => {
      const title = document.querySelector("#note-title");
      const blocks = [...document.querySelectorAll("#blocks .blk")];
      return (
        title &&
        title.readOnly === false &&
        blocks.length > 0 &&
        blocks.every((block) => {
          const body = block.querySelector("[data-block-body]");
          return body && body.textContent && body.textContent.trim() !== "…";
        })
      );
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForTimeout(180);
  }
  async function waitLegacyEditorReady() {
    await page.waitForFunction(() => {
      const active = document.activeElement;
      return (
        active instanceof HTMLElement &&
        active.matches('#blocks .blk.edit [contenteditable="true"]') &&
        active.classList.contains("ProseMirror") &&
        Boolean(active.closest(".block-editor-session"))
      );
    });
  }
  async function openLegacyEditor(index = 0) {
    await page.locator("#blocks .blk").nth(index).locator("[data-block-body]").click();
    await waitLegacyEditorReady();
  }
  async function openMenu() {
    await page.locator('[aria-label="Page menu"]').first().click();
    await page.waitForSelector(".page-actions-dialog");
  }
  async function closeMenu() {
    await page.keyboard.press("Escape");
    await page.locator(".page-actions-dialog").waitFor({ state: "hidden" });
  }
  async function toggleSwitch(label) {
    await page.locator(".page-actions-styles .style-toggle-row", { hasText: label }).locator("button").click();
  }
  async function save(noteId) {
    const before = await page.evaluate(() => window.fixture.savedEdits);
    await page.locator('button[aria-label="Save page"]').click();
    await page.waitForFunction(
      (count) => window.fixture.savedEdits > count,
      before,
    );
    await page.waitForFunction(
      () => !document.querySelector('[aria-label="Save page"]')?.hasAttribute("data-dirty"),
    );
    return page.evaluate((id) => window.fixture.body(id), noteId);
  }
  async function freshBlank() {
    await openFresh("blank");
  }
  async function shortcut(sequence, selector) {
    await freshBlank();
    await editor().click();
    await page.keyboard.type(sequence);
    await page.waitForTimeout(280);
    return { value: await raw(), count: await page.locator(selector).count() };
  }

  // 1. Default unified Notion-style inline canvas with no mode tabs.
  await openFresh("alpha");
  check("default editor is the single unified inline canvas", await page.locator("#blocks.notion-canvas").count() === 1);
  check("no row-editor click-to-open blocks are mounted", await page.locator("#blocks .blk").count() === 0);
  check("no Edit/Split/Preview mode tabs in the writing toolbar", await page.locator(".m3-editor-modes").count() === 0 && await page.locator("#blocks [role=radio]").count() === 0);
  check("no split or preview pane exists", await page.locator(".m3-source-split, .m3-preview").count() === 0);
  check("rich blocks are directly editable without clicking a block", await page.locator('#blocks .rich-segment [contenteditable="true"]').count() >= 1);
  for (const [label, selector] of [
    ["heading", "#blocks h1"],
    ["bold", "#blocks strong"],
    ["italic", "#blocks em"],
    ["inline code", "#blocks p code"],
    ["bullet list", "#blocks ul li"],
    ["ordered list", "#blocks ol li"],
    ["checklist", "#blocks .list-item .label"],
    ["quote", "#blocks blockquote"],
    ["code block", "#blocks .cm-content"],
    ["table", "#blocks .milkdown-table-block"],
    ["divider", "#blocks hr"],
  ]) {
    check(`${label} renders directly as a live block`, await page.locator(selector).count() >= 1);
  }
  check("raw unsupported segments mount editable source immediately", await page.locator("#blocks .raw-segment textarea").count() >= 2);
  check("raw segments keep the preserved-source hint and no Edit/Done swap", await page.locator("#blocks .raw-segment .raw-hint").first().textContent().then((text) => text.includes("Raw source preserved")) && await page.locator("#blocks .raw-segment").first().locator("button", { hasText: /^Edit$/ }).count() === 0);
  check("raw segments keep sanitized link previews without raw HTML execution", await page.locator("#blocks .raw-segment .raw-preview a").count() >= 1);
  await page.locator("#blocks .cm-content .cm-line").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" // live");
  await page.waitForFunction(() => window.wikiFlushBlock?.().includes("const value = 1; // live"));
  check("live code blocks remain editable after permission refresh", await page.locator("#blocks .cm-content").textContent().then((text) => text.includes("// live")));

  // 2. Overflow/page-actions raw access, synchronous flush, legacy opt-out.
  await freshBlank();
  await editor().click();
  await page.keyboard.type("Alpha");
  await openMenu();
  check("writing toolbar styles are inside the page actions dialog", await page.locator(".page-actions-dialog .page-actions-styles").count() === 1);
  check("overflow menu exposes raw Markdown and legacy row opt-out switches", await page.locator(".page-actions-styles .style-toggle-row", { hasText: "Markdown source" }).count() === 1 && await page.locator(".page-actions-styles .style-toggle-row", { hasText: "Continuous editing" }).count() === 1);
  await toggleSwitch("Markdown source");
  await page.waitForSelector("#m3-source");
  check("raw Markdown toggle flushes the live editor synchronously", await page.locator("#m3-source").inputValue() === "Alpha");
  check("raw Markdown mode has no split or preview pane", await page.locator(".m3-source-split, .m3-preview").count() === 0);
  check("source view is editable for an authorized editor", await page.locator("#m3-source").evaluate((node) => node.readOnly === false));
  await closeMenu();
  await openMenu();
  await toggleSwitch("Markdown source");
  await closeMenu();
  await page.waitForSelector("#blocks .rich-segment");
  check("leaving raw mode returns to the unified inline canvas with edits intact", await page.locator("#blocks.notion-canvas").count() === 1 && (await raw()) === "Alpha");

  // 3. Legacy stored preference (old auto-persisted false) falls back to unified canvas.
  await page.evaluate(() => localStorage.setItem("graphstead-continuous", "false"));
  await page.goto(`${origin}/?workspace=w&note=blank`);
  await page.waitForSelector("#blocks .rich-segment [contenteditable='true']");
  check("legacy stored false preference no longer opts out", await page.locator("#blocks.notion-canvas").count() === 1 && await page.locator("#blocks .blk").count() === 0);

  // 4. Explicit legacy row opt-out in overflow menu flushes and switches renderer.
  await editor().click();
  await page.keyboard.type("Legacy");
  await openMenu();
  await toggleSwitch("Continuous editing");
  await closeMenu();
  await page.waitForSelector("#blocks .blk");
  await page.waitForFunction(() => document.querySelector("#blocks [data-block-body]")?.textContent.includes("Legacy"));
  check("explicit opt-out switches to the legacy row renderer and persists its versioned key", await page.evaluate(() => localStorage.getItem("graphstead-editor-surface-v1") === "legacy-rows"));
  check("legacy renderer toggle flushed the live inline text first", await page.locator('#blocks [data-block-body]').first().textContent().then((text) => text.includes("Legacy")) && (await raw()) === "Legacy");
  await openMenu();
  await toggleSwitch("Continuous editing");
  await closeMenu();
  await page.waitForSelector("#blocks.notion-canvas .rich-segment");
  check("returning to inline editing restores the unified canvas", await page.evaluate(() => localStorage.getItem("graphstead-editor-surface-v1") === "unified") && await page.locator("#blocks .blk").count() === 0);

  // 5. Korean IME composition safety, including keyCode 229 guards.
  await freshBlank();
  await editor().click();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "ㅎ", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
  check("serialization stays deferred during Hangul composition", (await raw()) === "");
  await cdp.send("Input.insertText", { text: "한" });
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "한");
  await cdp.send("Input.imeSetComposition", { text: "ㄱ", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "글" });
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "한글");
  await page.keyboard.press("Space");
  await cdp.send("Input.imeSetComposition", { text: "ㅇ", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "입", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "입력", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "입력" });
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "한글 입력");
  check("Korean composition produces exact text with zero dropped or duplicated characters", (await raw()) === "한글 입력" && await editor().textContent() === "한글 입력");
  await freshBlank();
  await editor().click();
  await editor().evaluate((node) => {
    node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㅎ" }));
    for (const key of ["Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Tab"]) {
      node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: true, keyCode: 229 }));
    }
  });
  await page.waitForTimeout(250);
  check("keyCode 229 composition keys bypass commands and shortcuts", (await raw()) === "" && !(await visibleMenu()));
  await editor().evaluate((node) => node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ㅎ" })));
  await page.keyboard.type("ok");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "ok");
  check("composition end commits final input exactly once", (await raw()) === "ok");

  // 6. Live Markdown shortcuts.
  for (const [label, sequence, selector, expected] of [
    ["#", "# Heading", "#blocks h1", "# Heading"],
    ["##", "## Heading", "#blocks h2", "## Heading"],
    ["###", "### Heading", "#blocks h3", "### Heading"],
    ["-", "- item", "#blocks ul li", "- item"],
    ["*", "* item", "#blocks ul li", "* item"],
    ["1.", "1. item", "#blocks ol li", "1. item"],
    [">", "> quote", "#blocks blockquote", "> quote"],
  ]) {
    const result = await shortcut(sequence, selector);
    check(`Markdown shortcut ${label} creates live block and Markdown source`, result.count === 1 && result.value.replace(/\s+$/, "") === expected);
  }
  for (const [label, sequence] of [
    ["[]", "[] task"],
    ["[ ]", "[ ] task"],
    ["- [ ]", "- [ ] task"],
  ]) {
    await freshBlank();
    await editor().click();
    await page.keyboard.type(sequence);
    await page.waitForSelector("#blocks .list-item .label.unchecked");
    const value = await raw();
    check(`Markdown task shortcut ${label} creates live checklist`, /^[-*] \[ \] task$/.test(value.trim()));
  }
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("---");
    await page.waitForSelector("#blocks hr");
    const value = await raw();
    check("Markdown shortcut --- creates a live divider", (value === "---" || value === "***"));
  }
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("```");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".cm-content");
    await page.locator(".cm-content").click();
    await page.keyboard.type("const a = 1;");
    await page.waitForTimeout(250);
    const value = await raw();
    check("Markdown fence shortcut creates a live CodeMirror code block", value.includes("```") && value.includes("const a = 1;") && await page.locator(".lang-js, .milkdown-code-block .cm-content").count() >= 1);
  }

  // 7. Slash command menu.
  await freshBlank();
  await editor().click();
  await page.keyboard.type("/");
  await page.waitForSelector(".block-command-option");
  check("slash menu groups descriptive options", await page.locator(".block-command-heading").count() === 3 && await page.locator(".block-command-option svg").count() === await page.locator(".block-command-option small").count() && await page.locator(".block-command-option small").first().textContent().then((text) => text.length > 8));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(180);
  check("Escape closes slash menu and keeps literal slash", (await raw()) === "/" && !(await visibleMenu()));
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/heading");
  await page.waitForSelector(".block-command-option");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Slash");
  await page.waitForSelector("#blocks h1");
  check("slash command inserts live heading", (await raw()) === "# Slash");

  // 7b. Slash "Link to document" command: picker, canonical insertion, cancel and guards.
  await freshBlank();
  await editor().click();
  await page.keyboard.type("/");
  await page.waitForSelector(".block-command-option");
  check(
    "slash menu exposes Link to document with link icon and description",
    (await page.locator(".block-command-option").filter({ hasText: "Link to document" }).count()) === 1 &&
      (await page.locator(".block-command-option .doc-link-icon").count()) === 1 &&
      (await page.locator(".block-command-option").filter({ hasText: "Link to document" }).locator("small").textContent()) ===
        "Insert a link to another document",
  );
  await page.keyboard.type("link");
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".block-command-option").length === 1 &&
      document.querySelector(".block-command-option strong")?.textContent === "Link to document",
  );
  check("Link to document is searchable via /link", true);
  for (let i = 0; i < 4; i++) await page.keyboard.press("Backspace");
  await page.keyboard.type("doc");
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".block-command-option").length === 1 &&
      document.querySelector(".block-command-option strong")?.textContent === "Link to document",
  );
  check("Link to document is searchable via /doc", true);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".doc-link-dialog .move-panel input");
  check(
    "selecting Link to document removes the slash query and opens the picker focused",
    (await raw()) === "" &&
      (await page.evaluate(() => document.activeElement?.matches(".doc-link-dialog input"))) &&
      (await page.locator(".doc-link-dialog .move-target").count()) >= 2,
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".doc-link-dialog", { state: "detached" });
  await page.waitForTimeout(120);
  check(
    "Escape cancels the link picker without inserting a link and restores editor focus",
    (await raw()) === "" &&
      !(await page.locator("#blocks").textContent()).includes("[[") &&
      (await page.evaluate(() => Boolean(document.activeElement?.closest('#blocks [contenteditable="true"]')))),
  );
  await page.keyboard.type("After");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "After");
  check("editor remains usable at the caret after cancelling the link picker", (await raw()) === "After");

  await freshBlank();
  await editor().click();
  await page.keyboard.type("/link");
  await page.waitForSelector(".block-command-option");
  await editor().evaluate((node) => {
    node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㄴ" }));
    node.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true, keyCode: 229 }),
    );
    node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ㄴ" }));
  });
  await page.waitForTimeout(180);
  check(
    "IME composition Enter never triggers the document-link command",
    (await page.locator(".doc-link-dialog").count()) === 0 && (await raw()) === "/link",
  );

  await openFresh("rowseam");
  const middleParagraph = page.locator("#blocks .rich-segment p").nth(1);
  await middleParagraph.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+ArrowRight" : "Shift+End");
  await page.keyboard.type("/link");
  await page.waitForSelector(".block-command-option");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".doc-link-dialog .move-panel input");
  await page.locator(".doc-link-dialog input").fill("Field notes");
  await page.locator(".doc-link-dialog .move-target").first().click();
  await page.waitForSelector(".doc-link-dialog", { state: "detached" });
  await page.waitForFunction(() => window.wikiFlushBlock?.().includes("[[id:alpha|Field notes]]"));
  await page.waitForTimeout(120);
  const expectedInserted = "First.\n\n[[id:alpha|Field notes]]\n\nThird.";
  check(
    "picked document inserts canonical wikilink at the middle paragraph, not EOF",
    (await raw()) === expectedInserted &&
      (await page.evaluate(() => Boolean(document.activeElement?.closest('#blocks [contenteditable="true"]')))) &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true",
  );
  await page.keyboard.type(" tail");
  await page.waitForFunction(() => window.wikiFlushBlock?.().includes("[[id:alpha|Field notes]] tail"));
  check(
    "continued typing after the link keeps canonical wikilinks serialized",
    (await raw()) === "First.\n\n[[id:alpha|Field notes]] tail\n\nThird.",
  );
  check(
    "saving after slash link insertion persists the canonical markdown",
    (await save("rowseam")) === "First.\n\n[[id:alpha|Field notes]] tail\n\nThird.",
  );

  await freshBlank();
  await editor().click();
  await page.keyboard.type("/link");
  await page.waitForSelector(".block-command-option");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".doc-link-dialog .move-panel input");
  await page.locator(".doc-link-dialog input").fill("Target [draft]");
  await page.locator(".doc-link-dialog .move-target").first().click();
  await page.waitForSelector(".doc-link-dialog", { state: "detached" });
  await page.waitForFunction(() => window.wikiFlushBlock?.().includes("[[id:linkescape|"));
  check(
    "slash link insertion reuses citationLink escaping for bracketed titles",
    (await raw()) === "[[id:linkescape|Target \\[draft\\]]]",
  );

  await openFresh("alpha", "&role=viewer&write=0", false);
  await page.waitForSelector("#blocks .rich-segment [contenteditable='false']");
  await page.locator("#blocks .rich-segment [contenteditable='false']").first().click();
  await page.keyboard.type("/link");
  await page.waitForTimeout(180);
  check(
    "read-only mode exposes no document-link slash action or picker",
    (await page.locator(".doc-link-dialog, .block-command-option").count()) === 0 &&
      (await page.locator('#blocks [contenteditable="true"]').count()) === 0,
  );

  const koPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  koPage.setDefaultTimeout(12000);
  koPage.on("pageerror", (error) => failures.push(error.message));
  koPage.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource"))
      failures.push(message.text());
  });
  await koPage.addInitScript(() => {
    try {
      localStorage.setItem("graphstead-lang", "ko");
    } catch {}
  });
  await koPage.goto(`${origin}/?fresh=1&workspace=w&note=blank`);
  await koPage.waitForSelector("#blocks .rich-segment [contenteditable='true']");
  await koPage.locator('#blocks [contenteditable="true"]').first().click();
  await koPage.keyboard.type("/");
  await koPage.waitForSelector(".block-command-option");
  check(
    "Korean slash menu shows localized 문서 링크 label and description",
    (await koPage.locator(".block-command-option").filter({ hasText: "문서 링크" }).count()) === 1 &&
      (await koPage.locator(".block-command-option").filter({ hasText: "문서 링크" }).locator("small").textContent()) ===
        "다른 문서로 연결되는 링크를 삽입합니다" &&
      (await koPage.locator(".block-command-option .doc-link-icon").count()) === 1,
  );
  await koPage.keyboard.type("문서");
  await koPage.waitForFunction(
    () =>
      document.querySelectorAll(".block-command-option").length === 1 &&
      document.querySelector(".block-command-option strong")?.textContent === "문서 링크",
  );
  check("Link to document is searchable via /문서 in Korean", true);
  for (let i = 0; i < 2; i++) await koPage.keyboard.press("Backspace");
  await koPage.keyboard.type("링크");
  await koPage.waitForFunction(
    () =>
      document.querySelectorAll(".block-command-option").length === 1 &&
      document.querySelector(".block-command-option strong")?.textContent === "문서 링크",
  );
  check("Link to document is searchable via /링크 in Korean", true);
  await koPage.close();

  // 8. Floating toolbar formatting and inline marks.
  await freshBlank();
  await editor().click();
  await page.keyboard.type("Passage tail");
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < 7; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.waitForSelector('.milkdown-toolbar button[aria-label="Bold"]');
  await page.locator('.milkdown-toolbar button[aria-label="Bold"]').click();
  await page.waitForSelector("#blocks strong");
  check("floating toolbar applies bold to the live selection", (await raw()) === "**Passage** tail");

  // 9. Enter, Backspace and edge arrow navigation across segments.
  await freshBlank();
  await editor().click();
  await page.keyboard.type("Alpha");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Beta");
  await page.waitForTimeout(250);
  check("Enter splits a live paragraph with exact Markdown", (await raw()) === "Alpha\n\nBeta" && await page.locator("#blocks .editor p").count() === 2);
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("- One");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Two");
    await page.waitForTimeout(250);
    const value = await raw();
    check("Enter continues a live list item", /^- One\n- Two$/.test(value) && await page.locator("#blocks ul li").count() === 2);
  }
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("# Title");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Body");
    await page.waitForTimeout(250);
    check("Enter after heading continues with a paragraph", (await raw()) === "# Title\n\nBody" && await page.locator("#blocks h1").count() === 1);
  }
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("# ");
    await page.waitForSelector("#blocks .editor h1");
    await page.keyboard.press("Backspace");
    await page.waitForFunction(() => !document.querySelector("#blocks .editor h1"));
    check("Backspace converts an empty heading back to a paragraph", (await raw()) === "");
  }
  {
    await freshBlank();
    await editor().click();
    await page.keyboard.type("- item");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(250);
    check("Backspace lifts an empty list continuation to a paragraph", await page.locator("#blocks .editor > ul + p, #blocks .editor p").count() >= 1 && await page.locator("#blocks .editor li").count() === 1);
  }
  {
    await openFresh("rawonly");
    const richEditors = page.locator('#blocks [contenteditable="true"]');
    check("mixed canvas exposes raw and pending rich segments", await page.locator("#blocks .raw-segment textarea").count() === 1 && await richEditors.count() === 1);
    await richEditors.last().click();
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(180);
    check("ArrowUp at edge moves to the previous raw segment at its end", await page.evaluate(() => document.activeElement?.matches(".raw-textarea") && document.activeElement.selectionStart === document.activeElement.value.length));
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(180);
    check("ArrowDown at edge moves to the next rich segment", await page.evaluate(() => document.activeElement?.matches('[contenteditable="true"]')));
  }
  {
    await openFresh("mixed");
    // move caret to the start of the rich heading via a pointer click near the left edge
    await page.locator("#blocks .rich-segment [contenteditable='true']").first().click({ position: { x: 2, y: 10 } });
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(180);
    check("ArrowLeft at the start of a rich segment reaches the previous raw source", await page.evaluate(() => document.activeElement?.matches(".raw-textarea")));
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(180);
    check("ArrowRight at the end of a raw segment returns to the next rich segment", await page.evaluate(() => document.activeElement?.matches('[contenteditable="true"]')));
  }
  {
    await openFresh("alpha");
    await page.locator("#blocks .cm-content .cm-line").first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(180);
    const afterCodeArrow = await page.evaluate(() => {
      const active = document.activeElement;
      return {
        raw: Boolean(active?.matches(".raw-textarea")),
        inCode: Boolean(active?.closest(".cm-editor")),
        inMilkdown: Boolean(active?.closest(".milkdown")),
        selection: window.getSelection()?.toString() || "",
      };
    });
    check(
      "ArrowRight from CodeMirror stays in adjacent rich content instead of skipping table and divider",
      !afterCodeArrow.raw && (afterCodeArrow.inCode || afterCodeArrow.inMilkdown),
    );
  }

  // 10. Pending separator bug and synchronous save/reload mixed-source fidelity.
  await page.evaluate(() => sessionStorage.clear());
  await openFresh("rawonly");
  await page.locator('#blocks [contenteditable="true"]').last().click();
  await page.keyboard.type("a");
  check("synchronous save keeps the pending insertion separator on first edit", (await save("rawonly")) === "[[x]]\n\na");
  await page.locator('#blocks [contenteditable="true"]').last().click();
  await page.keyboard.press("End");
  await page.keyboard.type("b");
  check("second edit keeps the separator instead of gluing to raw source", (await save("rawonly")) === "[[x]]\n\nab");
  await page.locator('#blocks [contenteditable="true"]').last().click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  check("clearing pending insertion restores exact raw source", (await save("rawonly")) === "[[x]]");
  await reloadNote("rawonly");
  check("cleared source reloads unchanged", (await raw()) === "[[x]]");

  await page.evaluate(() => sessionStorage.clear());
  const mixedBody =
    "\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Title\r\n\r\nBody text\r\n\r\n[[Synthetic target|Café]]\r\n\r\n> [!NOTE]\r\n> Raw callout\r\n";
  await openFresh("mixed");
  check("mixed source exposes exact raw textarea and sanitized preview", await page.locator('#blocks .raw-segment[data-t="p"] textarea').inputValue() === "[[Synthetic target|Café]]" && await page.locator("#blocks .raw-segment .raw-preview .callout").count() === 1);
  await page.locator("#blocks .rich-segment p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" updated");
  await openMenu();
  await toggleSwitch("Markdown source");
  await closeMenu();
  await page.waitForSelector("#m3-source");
  check("raw mode toggle synchronously flushes the latest live rich edit", await page.locator("#m3-source").inputValue() === mixedBody.replace("Body text", "Body text updated").replace(/\r\n/g, "\n"));
  await page.locator("#m3-source").fill(mixedBody.replace(/\r\n/g, "\n").replace("Body text", "Body text updated by source"));
  await openMenu();
  await toggleSwitch("Markdown source");
  await closeMenu();
  await page.waitForSelector("#blocks .rich-segment");
  const mixedSaved = await save("mixed");
  check("mixed-source save preserves BOM, CRLF, frontmatter, wiki link and callout neighbors", mixedSaved === mixedBody.replace("Body text", "Body text updated by source") && mixedSaved.startsWith("\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Title\r\n\r\nBody text updated by source\r\n\r\n[[Synthetic target|Café]]\r\n\r\n> [!NOTE]\r\n> Raw callout\r\n"));
  await reloadNote("mixed");
  check("mixed-source edit and exact neighbors survive reload", (await raw()) === mixedBody.replace("Body text", "Body text updated by source"));
  const wiki = page.locator('#blocks .raw-segment[data-t="p"] textarea');
  await wiki.evaluate((node) => {
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  });
  await page.keyboard.type(" edited");
  await page.waitForTimeout(300);
  check("raw segments are editable inline without a click-to-open box", (await wiki.inputValue()) === "[[Synthetic target|Café]] edited" && (await raw()).includes("[[Synthetic target|Café]] edited"));
  check("sanitized link preview remains the only rendered raw navigation", await page.locator('#blocks .raw-segment[data-t="p"] .raw-preview a').count() === 1);

  // 11. Raw HTML never executes; source stays exact.
  await page.evaluate(() => {
    window.__rawPwned = false;
  });
  await openFresh("html");
  await page.waitForTimeout(250);
  check("unsupported raw HTML stays source text and never executes", (await page.evaluate(() => window.__rawPwned)) !== true && await page.locator("#blocks script").count() === 0 && await page.locator("#blocks .raw-segment textarea").first().inputValue() === "<script>window.__rawPwned = true</script>");

  // 12. Effective access gating: viewers, direct-share editors, revocation, 403, unauthenticated.
  await openFresh("alpha", "&role=viewer&write=0", false);
  await page.waitForSelector("#blocks .rich-segment [contenteditable='false']");
  check("read-only viewer never sees editable surfaces", await page.locator('[contenteditable="true"]').count() === 0 && await page.locator("#note-title").evaluate((node) => node.readOnly === true) && await page.locator("#blocks textarea, #m3-source").count() === 0 && await page.locator('button[aria-label="Save page"]').isDisabled());
  await openMenu();
  await toggleSwitch("Markdown source");
  await closeMenu();
  await page.waitForSelector("#m3-source");
  check("read-only viewer source view is non-editable", await page.locator("#m3-source").evaluate((node) => node.readOnly === true));
  await openFresh("alpha", "&role=viewer&write=1");
  await page.waitForSelector("#blocks .rich-segment [contenteditable='true']");
  check("direct-share editor can edit without workspace membership", await page.locator('#blocks [contenteditable="true"]').count() >= 1 && await page.locator("#note-title").evaluate((node) => node.readOnly === false) && await page.locator('button[aria-label="Save page"]').isDisabled() === false);
  await openFresh("alpha");
  await page.evaluate(() => window.fixture.setWrite(false));
  await page.waitForFunction(() => document.querySelector("#note-title")?.readOnly === true && document.querySelectorAll('[contenteditable="true"]').length === 0);
  check("live revocation removes every editable surface and disables save", await page.locator("#blocks raw, #blocks textarea").count() === 0 && await page.locator('button[aria-label="Save page"]').isDisabled());
  await page.evaluate(() => window.fixture.setWrite(true));
  await page.waitForFunction(() => document.querySelector("#note-title")?.readOnly === false && document.querySelectorAll('#blocks [contenteditable="true"]').length > 0);
  check("restored access re-enables inline editing", await page.locator("#note-title").evaluate((node) => node.readOnly === false));
  await page.evaluate(() => window.fixture.setPermStatus(403));
  await page.waitForFunction(() => !document.querySelector("#blocks"));
  check("403 permission refresh clears the editor and leaves no editable surface", await page.locator('#blocks [contenteditable="true"], #blocks textarea').count() === 0 && await page.locator("#note-title").count() === 0);

  // 12b. Immediate access downgrade and transient failure preserve recent typing and dirty state.
  await openFresh("blank");
  await editor().click();
  await page.keyboard.type("rev");
  await page.evaluate(() => window.fixture.setWrite(false));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelectorAll('#blocks [contenteditable="true"]').length === 0 &&
      document.querySelector("#blocks")?.textContent.includes("rev"),
  );
  check(
    "immediate write-to-read-only refresh keeps recent typing and dirty state",
    (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0,
  );
  await page.evaluate(() => window.fixture.setWrite(true));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === false &&
      document.querySelector('#blocks [contenteditable="true"]')?.textContent.includes("rev"),
  );
  check(
    "write recovery keeps typed text editable and dirty without any save request",
    (await page.locator('#blocks [contenteditable="true"]').textContent()).includes("rev") &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0,
  );

  await openFresh("blank");
  await editor().click();
  await page.keyboard.type("Q");
  await page.evaluate(() => window.fixture.setPermStatus(500));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelector("#blocks")?.textContent.includes("Q"),
  );
  check(
    "transient permission 500 preserves recent typing and dirty state without a save request",
    (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0,
  );
  await page.evaluate(() => window.fixture.setPermStatus(0));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === false &&
      document.querySelector('#blocks [contenteditable="true"]')?.textContent.includes("Q"),
  );
  check(
    "transient permission recovery restores typed text and dirty state",
    (await page.locator('#blocks [contenteditable="true"]').textContent()).includes("Q") &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0,
  );

  await openFresh("blank");
  await editor().click();
  await page.keyboard.type("prefix");
  await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(() => window.fixture.setWrite(false));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelector("#blocks")?.textContent.includes("prefix") &&
      !document.querySelector("#blocks")?.textContent.includes("하"),
  );
  check(
    "IME composition write downgrade preserves committed prefix without unfinished Hangul",
    (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0 &&
      !(await page.locator("#blocks").textContent()).includes("하"),
  );
  await page.evaluate(() => window.fixture.setWrite(true));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === false &&
      document.querySelector('#blocks [contenteditable="true"]')?.textContent === "prefix",
  );
  check(
    "IME composition write recovery keeps prefix editable and dirty without writes",
    (await raw()) === "prefix" &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0 &&
      (await page.locator('#blocks [contenteditable="true"]').textContent()) === "prefix",
  );

  await openFresh("blank");
  await editor().click();
  await page.keyboard.type("prefix");
  await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(() => window.fixture.setPermStatus(500));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelector("#blocks")?.textContent.includes("prefix") &&
      !document.querySelector("#blocks")?.textContent.includes("하"),
  );
  check(
    "IME composition transient 500 preserves committed prefix without unfinished Hangul",
    (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0 &&
      !(await page.locator("#blocks").textContent()).includes("하"),
  );
  await page.evaluate(() => window.fixture.setPermStatus(0));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === false &&
      document.querySelector('#blocks [contenteditable="true"]')?.textContent === "prefix",
  );
  check(
    "IME composition 500 recovery keeps prefix editable and dirty without writes",
    (await raw()) === "prefix" &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0 &&
      (await page.locator('#blocks [contenteditable="true"]').textContent()) === "prefix",
  );

  await openFresh("blank");
  await editor().click();
  await page.keyboard.type("recent");
  await page.evaluate(() => window.fixture.setPermissionOverride({ read: true, admin: false }));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelectorAll('#blocks [contenteditable="true"]').length === 0 &&
      document.querySelector("#blocks")?.textContent.includes("recent"),
  );
  check(
    "invalid permission payload preserves committed typing in recoverable read-only mode",
    (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0,
  );
  await page.evaluate(() => window.fixture.setPermissionOverride(null));
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === false &&
      document.querySelector('#blocks [contenteditable="true"]')?.textContent === "recent",
  );
  check(
    "valid recovery after invalid permission payload keeps recent editable and dirty without writes",
    (await raw()) === "recent" &&
      (await page.locator('button[aria-label="Save page"]').getAttribute("data-dirty")) === "true" &&
      (await page.evaluate(() => window.fixture.writePuts)) === 0 &&
      (await page.locator('#blocks [contenteditable="true"]').textContent()) === "recent",
  );

  // 12c. Superseded permission responses cannot undo a newer write-disabled refresh.
  await openFresh("alpha");
  await page.evaluate(() => {
    window.fixture.holdPermissions = true;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForFunction(() => window.fixture.pendingPermissions.length >= 2);
  await page.evaluate(() => {
    window.fixture.write = false;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForFunction(() => window.fixture.pendingPermissions.length >= 4);
  check(
    "new permission refresh aborts superseded permission requests",
    await page.evaluate(
      () =>
        window.fixture.pendingPermissions[0].signal?.aborted === true &&
        window.fixture.pendingPermissions[1].signal?.aborted === true,
    ),
  );
  await page.evaluate(() => {
    window.fixture.pendingPermissions[2].resolve();
    window.fixture.pendingPermissions[3].resolve();
  });
  await page.waitForFunction(
    () =>
      document.querySelector("#note-title")?.readOnly === true &&
      document.querySelectorAll('#blocks [contenteditable="true"]').length === 0 &&
      document.querySelector(".cm-content")?.getAttribute("contenteditable") === "false" &&
      document.querySelector('button[aria-label="Save page"]')?.disabled === true,
  );
  check(
    "newer write-disabled response keeps title, CodeMirror and save read-only",
    (await page.evaluate(
      () =>
        document.querySelector("#note-title")?.readOnly === true &&
        document.querySelector(".cm-content")?.getAttribute("contenteditable") === "false" &&
        document.querySelector('button[aria-label="Save page"]')?.disabled === true,
    )),
  );
  await page.evaluate(() => {
    window.fixture.pendingPermissions[0].resolve();
    window.fixture.pendingPermissions[1].resolve();
  });
  await page.waitForTimeout(220);
  check(
    "late write-enabled response cannot re-enable title, CodeMirror or save",
    await page.evaluate(
      () =>
        document.querySelector("#note-title")?.readOnly === true &&
        document.querySelectorAll('#blocks [contenteditable="true"]').length === 0 &&
        document.querySelector(".cm-content")?.getAttribute("contenteditable") === "false" &&
        document.querySelector('button[aria-label="Save page"]')?.disabled === true,
    ),
  );
  await openFresh("alpha", "&auth=0", false);
  await page.waitForSelector(".login-pane");
  check("unauthenticated visitor sees no editor or save action", await page.locator("#blocks, #note-title, #m3-source, button[aria-label='Save page']").count() === 0);

  // 13. Responsive sanity at 390px.
  await page.setViewportSize({ width: 390, height: 844 });
  await openFresh("alpha");
  check("mobile 390px unified canvas has no document horizontal overflow", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // 14. Legacy row opt-out keeps its row-editing regressions covered.
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLegacy("rowinsert");
  check("legacy row editor renders row blocks without mode tabs", await page.locator("#blocks .blk").count() === 1 && await page.locator(".m3-editor-modes").count() === 0);
  await page.locator(".addblk").click();
  await waitLegacyEditorReady();
  await page.locator('#blocks .blk.edit [contenteditable="true"]').click();
  await page.keyboard.type("Added");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "First paragraph.\n\nAdded");
  check("legacy row add block reuses the trailing separator", (await raw()) === "First paragraph.\n\nAdded");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll('#blocks [contenteditable="true"]').length === 0);

  await openLegacy("rowpending");
  const blankRect = await page.locator("#blocks").boundingBox();
  await page.mouse.click(blankRect.x + blankRect.width - 12, blankRect.y + blankRect.height - 12);
  await waitLegacyEditorReady();
  await page.locator('#blocks .blk.edit [contenteditable="true"]').click();
  await page.keyboard.type("Added");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "First paragraph.\n\nAdded");
  check("legacy row pending insertion adds exactly one separator", (await raw()) === "First paragraph.\n\nAdded");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "First paragraph.");
  check("legacy row clearing pending insertion restores exact source", (await raw()) === "First paragraph.");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll('#blocks [contenteditable="true"]').length === 0);

  const losslessSource = "\ufeffFirst Cafe\u0301.\r\n\r\nSecond.\r\n\r\n[[Third|별]]\r\n";
  await openLegacy("rowseamlossless");
  await page.getByRole("button", { name: "Add block below", exact: true }).first().click();
  await waitLegacyEditorReady();
  check("legacy row gutter insertion is pending until input", (await raw()) === losslessSource);
  await page.locator('#blocks .blk.edit [contenteditable="true"]').click();
  await page.keyboard.type("Inserted");
  await page.waitForFunction(() => window.wikiFlushBlock?.().includes("Inserted"));
  check(
    "legacy row gutter inserts at its row with exact lossless neighbors",
    (await raw()) === losslessSource.replace(".\r\n\r\nSecond", ".\r\n\r\nInserted\r\n\r\nSecond"),
  );
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.waitForFunction((source) => window.wikiFlushBlock?.() === source, losslessSource);
  check("legacy row clearing gutter insertion restores exact source", (await raw()) === losslessSource);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll('#blocks [contenteditable="true"]').length === 0);

  await openLegacy("rowseam");
  await openLegacyEditor(0);
  await page.locator("#blocks .blk.edit .kind").click();
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "Second.\n\nFirst.\n\nThird.");
  check(
    "legacy row menu move preserves bytes and closes the editor",
    (await raw()) === "Second.\n\nFirst.\n\nThird." && await page.locator('#blocks [contenteditable="true"]').count() === 0,
  );

  await openLegacy("rowseam");
  await page.locator(".block-handle").first().dragTo(page.locator("#blocks .blk").nth(2));
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "Second.\n\nThird.\n\nFirst.");
  check("legacy row drag moves rows with exact bytes", (await raw()) === "Second.\n\nThird.\n\nFirst.");

  await openLegacy("rowseam");
  await page.locator("#blocks .blk").last().focus();
  await page.keyboard.press("Alt+ArrowUp");
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "First.\n\nThird.\n\nSecond.");
  await page.waitForFunction(() => document.activeElement === document.querySelectorAll("#blocks .blk")[1]);
  check(
    "legacy row keyboard move retains focus and exact bytes",
    (await raw()) === "First.\n\nThird.\n\nSecond." && await page.locator("#blocks .blk").nth(1).evaluate((node) => node === document.activeElement),
  );

  for (const last of [0, 1]) {
    await openLegacy("rowselect");
    const points = await page.evaluate((last) => {
      const bodies = [...document.querySelectorAll("#blocks .blk [data-block-body]")];
      function point(index, offset) {
        const element = bodies[index];
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.textContent) node = walker.nextNode();
        const range = document.createRange();
        range.setStart(node, Math.min(offset, node.textContent.length));
        range.collapse(true);
        const rect = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y + rect.height / 2 };
      }
      return [point(0, 1), point(last, 8)];
    }, last);
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    await page.mouse.move(points[1].x, points[1].y, { steps: 12 });
    await page.waitForFunction(() => !window.getSelection().isCollapsed);
    await page.mouse.up();
    check(
      `legacy row drag selection across ${last + 1} blocks stays selected without editing`,
      (await page.evaluate(() => !window.getSelection().isCollapsed)) &&
        (await raw()) === "First paragraph.\n\nSecond paragraph." &&
        (await page.locator('#blocks [contenteditable="true"]').count()) === 0,
    );
  }

  await openLegacy("rowseam");
  await page.locator("#blocks .blk").nth(1).locator("[data-block-body]").click();
  await waitLegacyEditorReady();
  await page.locator('#blocks .blk.edit [contenteditable="true"]').click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("/link");
  await page.waitForSelector(".block-command-option");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".doc-link-dialog .move-panel input");
  await page.locator(".doc-link-dialog input").fill("Field notes");
  await page.locator(".doc-link-dialog .move-target").first().click();
  await page.waitForSelector(".doc-link-dialog", { state: "detached" });
  await page.waitForFunction(() => window.wikiFlushBlock?.() === "First.\n\n[[id:alpha|Field notes]]\n\nThird.");
  check(
    "legacy row slash Link to document inserts canonical wikilink in the active row",
    (await raw()) === "First.\n\n[[id:alpha|Field notes]]\n\nThird." &&
      (await page.evaluate(() => Boolean(document.activeElement?.closest('#blocks .blk.edit [contenteditable="true"]')))),
  );
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll('#blocks [contenteditable="true"]').length === 0);

  for (const href of ["javascript:alert(1)", "data:text/html,unsafe", "https://example.invalid/path?q=1#note"]) {
    await openLegacy("rowlinks");
    await openLegacyEditor(0);
    const rowEditor = page.locator('#blocks .blk.edit [contenteditable="true"]');
    await rowEditor.locator("p").click({ position: { x: 1, y: 10 } });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
    await page.waitForFunction(() => getSelection()?.isCollapsed && getSelection()?.anchorOffset === 0);
    for (let i = 0; i < 7; i++) await page.keyboard.press("Shift+ArrowRight");
    await page.waitForFunction(() => getSelection()?.toString() === "Passage");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.locator('.milkdown-toolbar button[aria-label="Link"]').click();
    const input = page.locator(".link-edit input");
    await input.waitFor({ state: "visible" });
    await input.fill(href);
    await input.press("Enter");
    const safe = href.startsWith("https:");
    if (safe) {
      await rowEditor.locator("a").waitFor();
      await page.waitForFunction(() => window.wikiFlushBlock?.().includes("example.invalid"));
      await page.waitForFunction(() => !!document.activeElement?.closest(".editor"));
    } else await page.waitForTimeout(180);
    check(
      `legacy row link ${safe ? "keeps safe target and restores editor focus" : `rejects unsafe ${href.split(":")[0]} scheme`}`,
      safe
        ? (await raw()) === `[Passage](${href}) tail` &&
            (await page.evaluate(() => !!document.activeElement?.closest(".editor")))
        : (await raw()) === "Passage tail",
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelectorAll('#blocks [contenteditable="true"]').length === 0);
  }
  check("no script errors", failures.length === 0);
  console.log(`Browser regressions: ${checks} passed, 0 failed`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
