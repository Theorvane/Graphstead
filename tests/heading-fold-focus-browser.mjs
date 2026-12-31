import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const outputDir = "test-results/heading-fold-focus";
mkdirSync(outputDir, { recursive: true });

const MAIN_BODY =
  "# Root\nroot body\n\n## Alpha\nalpha body\n\n### Deep\ndeep body\n\n## Beta\nbeta body\n\n# Next\nnext body\n";

const stats = {
  pages: 0,
  scenarios: 0,
  passed: 0,
  failed: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  externalRequests: 0,
  cspViolations: 0,
};
const results = [];
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (400|403|404|409|422|429|503)/;

async function waitForCondition(predicate, message = "condition", timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(await predicate(), message);
}

async function scenario(name, fn) {
  stats.scenarios += 1;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    stats.passed += 1;
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    stats.failed += 1;
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 12).join("\n  "));
  }
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const summaryOf = (note) => ({
  id: note.id,
  workspace_id: note.workspace_id,
  title: note.title,
  rev: note.rev,
  indexed: note.indexed,
  updated: note.updated,
  icon: note.icon,
  cover: note.cover,
});

function addNote(base, id, title, body, workspaceId = "w") {
  base.notes.set(id, {
    id,
    workspace_id: workspaceId,
    title,
    body,
    rev: 1,
    indexed: 1,
    updated: "2026-01-01T00:00:00Z",
    icon: "",
    cover: "",
    collaborative: false,
    restricted: false,
  });
}

const tallBody = () => {
  const paragraphBlock = (label) =>
    Array.from(
      { length: 12 },
      (_, index) => `${label} paragraph ${index} with enough words to occupy a comfortable reading line.`,
    ).join("\n\n");
  return `# Root\n\n${paragraphBlock("root")}\n\n## Alpha\n\n${paragraphBlock("alpha")}\n\n### Deep\n\n${paragraphBlock("deep")}\n\n## Beta\n\n${paragraphBlock("beta")}\n`;
};

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    hasTouch = width === 390,
    lang = "en",
    theme = "light",
    setup,
  } = options;
  const base = createCollectionFixture({ role: "owner", lang, distDir });
  base.notes.get("a").title = "Page a";
  base.notes.get("a").body = MAIN_BODY;
  addNote(base, "b", "Second page", "# Second\nsecond body\n\n## Second child\nsecond child body\n");
  addNote(
    base,
    "c",
    "Workspace beta page",
    "# Gamma\ngamma body\n\n## Gamma child\ngamma child body\n",
    "w2",
  );
  const controls = {
    permissions: { read: true, write: true },
    loggedOut: false,
    searchCitations: [],
    mutations: [],
    templates: [],
  };
  setup?.(base, controls);
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const externalRequests = [];
  const cspViolations = [];
  context.on("page", () => {
    stats.pages += 1;
  });
  context.on("weberror", (webError) => {
    stats.uncaughtErrors += 1;
    pageErrors.push(webError.error()?.message ?? String(webError.error()));
  });
  context.on("console", (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to load/i.test(text)) {
      stats.cspViolations += 1;
      cspViolations.push(text);
    }
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(text)) return;
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(text);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.addInitScript(
    ({ lang: language, theme: colorScheme }) => {
      if (location.origin !== "https://example.invalid") return;
      localStorage.setItem("graphstead-lang", language);
      localStorage.setItem("wiki-theme", colorScheme);
      localStorage.setItem("graphstead-workspace", "w");
    },
    { lang, theme },
  );
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== "example.invalid") {
      stats.externalRequests += 1;
      externalRequests.push(url.href);
      return route.abort();
    }
    const path = url.pathname;
    const method = request.method();
    if (method !== "GET") controls.mutations.push({ method, path });
    if (method === "GET" && path === "/api/workspaces") {
      return route.fulfill({
        json: [
          { id: "w", role: "owner", name: "Alpha" },
          { id: "w2", role: "owner", name: "Beta" },
        ],
      });
    }
    if (method === "GET" && path === "/api/notes") {
      const workspaceId = request.headers()["x-workspace-id"] || "w";
      const items = [...base.notes.values()]
        .filter((note) => (note.workspace_id ?? "w") === workspaceId)
        .map(summaryOf);
      return route.fulfill({ json: items });
    }
    if (path === "/api/session") {
      if (controls.loggedOut) return route.fulfill({ status: 401, json: { detail: "Unauthorized" } });
    }
    if (path === "/api/logout" && method === "POST") {
      controls.loggedOut = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (path === "/api/login" && method === "POST") {
      controls.loggedOut = false;
      return route.fulfill({
        json: {
          csrf: "fixture",
          workspace_id: "w",
          role: "owner",
          user: { id: "u", display_name: "User", is_admin: false },
        },
      });
    }
    if (method === "GET" && path === "/api/search") {
      const query = (url.searchParams.get("q") || "").toLowerCase();
      const matches = controls.searchCitations.filter(
        (item) =>
          item.snippet.toLowerCase().includes(query) ||
          item.heading.toLowerCase().includes(query) ||
          item.title.toLowerCase().includes(query),
      );
      return route.fulfill({ json: matches });
    }
    const permissionMatch = /^\/api\/notes\/([^/]+)\/permissions$/.exec(path);
    if (permissionMatch && method === "GET") {
      const noteId = decodeURIComponent(permissionMatch[1]);
      return route.fulfill({
        json: {
          id: noteId,
          read: controls.permissions.read,
          write: controls.permissions.write,
          admin: false,
          restricted: false,
          parent_id: null,
          grants: [],
        },
      });
    }
    if (path === "/api/note-templates" && method === "GET") {
      return route.fulfill({
        json: {
          templates: controls.templates.map((template) => ({
            id: template.id,
            rev: template.rev,
            name: template.name,
            description: template.description,
            icon: template.icon,
            updated: template.updated,
          })),
          can_manage: true,
          can_create_root: true,
        },
      });
    }
    const templateMatch = /^\/api\/note-templates\/([^/]+)$/.exec(path);
    if (templateMatch && method === "GET") {
      const templateId = decodeURIComponent(templateMatch[1]);
      const template = controls.templates.find((item) => item.id === templateId);
      if (!template) return route.fulfill({ status: 404, json: { detail: "template_not_found" } });
      return route.fulfill({ json: { template: clone(template) } });
    }
    return base.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    await fn({ page, base, controls, width, lang, theme });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "unexpected console errors");
    assert.deepEqual(externalRequests, [], "external requests");
    assert.deepEqual(cspViolations, [], "CSP violations");
  } finally {
    await context.close();
  }
}

const label = (lang, key, vars = {}) => {
  const copy = {
    en: {
      collapse: "Collapse {{title}}",
      expand: "Expand {{title}}",
      focus: "Focus {{title}}",
      exit: "Back / Exit focus",
      outline: "Outline",
      searchContent: "Search content",
      openPassage: "Open passage",
      source: "Markdown source",
      accountMenu: "Account menu",
    },
    ko: {
      collapse: "{{title}} 접기",
      expand: "{{title}} 펼치기",
      focus: "{{title}} 집중하기",
      exit: "뒤로 / 집중 종료",
      outline: "목차",
      searchContent: "본문 검색",
      openPassage: "이 문단 열기",
      source: "Markdown 원문",
      accountMenu: "계정 메뉴",
    },
  }[lang][key];
  return copy.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? ""));
};

async function waitForEditor(page) {
  await page.locator("#blocks .milkdown .editor").first().waitFor();
  await page.locator("#blocks [data-heading-control]").first().waitFor();
}

async function headingState(page) {
  return page.evaluate(() => {
    const editor = document.querySelector("#blocks .milkdown .editor");
    const headings = editor
      ? [...editor.querySelectorAll("h1,h2,h3,h4,h5,h6")]
          .filter((heading) => heading.closest(".milkdown .editor") === editor)
          .map((heading) => {
            const style = getComputedStyle(heading);
            return {
              tag: heading.tagName,
              text: heading.textContent?.trim() ?? "",
              visible: heading.getClientRects().length > 0 && style.display !== "none",
              display: style.display,
            };
          })
      : [];
    const controls = [...document.querySelectorAll("#blocks [data-heading-control='fold']")].map(
      (button) => ({
        id: button.dataset.headingId,
        label: button.getAttribute("aria-label"),
        expanded: button.getAttribute("aria-expanded"),
        box: button.getBoundingClientRect().toJSON(),
      }),
    );
    return {
      headings,
      controls,
      focusBar: Boolean(document.querySelector("[data-heading-focus-bar]")),
      focusText: document.querySelector("[data-heading-focus-bar]")?.textContent ?? "",
      hiddenBlocks: editor?.querySelectorAll(".heading-fold-hidden").length ?? 0,
      canonicalText: editor?.textContent ?? "",
    };
  });
}

async function openOutline(page, lang) {
  const sheet = page.locator(".sheet .ctx:visible");
  if ((await sheet.count()) === 0) {
    const desktop = page.locator("#context .ctx:visible");
    if ((await desktop.count()) === 0) {
      await page.locator("[data-context-toggle='true']:visible").first().click();
    }
  }
  const root = (await page.locator(".sheet .ctx:visible").count()) > 0 ? ".sheet .ctx" : "#context .ctx";
  await page.locator(root).waitFor();
  await page
    .locator(`${root} [role=tab]`)
    .filter({ hasText: label(lang, "outline") })
    .click();
  await page.locator(`${root} .toc-row`).first().waitFor();
  return root;
}

async function toggleSourceMode(page, lang, source) {
  await page.locator("[aria-label='Page menu']:visible").first().click();
  const toggle = page.getByRole("switch", { name: label(lang, "source") });
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== (source ? "true" : "false")) {
    await toggle.click();
  }
  await page.keyboard.press("Escape");
  await page.locator(".page-actions-dialog").waitFor({ state: "hidden" }).catch(() => {});
  if (source) await page.locator(".source-live textarea").waitFor();
  else await page.locator("#blocks .milkdown .editor").first().waitFor();
}

async function waitForHiddenText(page, text, expectedDisplay = "none") {
  await waitForCondition(
    () =>
      page.evaluate(
        ({ text: needle, expectedDisplay: expected }) => {
          const editor = document.querySelector("#blocks .milkdown .editor");
          if (!editor) return false;
          const node = [...editor.children].find(
            (child) => child.textContent?.trim() === needle && child.matches("p,h1,h2,h3,h4,h5,h6"),
          );
          if (!node) return false;
          const display = getComputedStyle(node).display;
          const rects = node.getClientRects().length;
          return expected === "none" ? display === "none" && rects === 0 : display !== "none" && rects > 0;
        },
        { text, expectedDisplay },
      ),
    `hidden text state ${text} ${expectedDisplay}`,
  );
}

async function stableCaretSnapshot(page, expectedTop) {
  let snapshot;
  await waitForCondition(async () => {
    snapshot = await page.evaluate(async (expected) => {
      if (document.fonts.status === "loading") return null;
      const scroll = document.querySelector("#main .scroll");
      const selection = window.getSelection();
      const anchor = selection?.anchorNode?.parentElement;
      if (!scroll || !anchor?.closest("#blocks") || !document.activeElement?.closest("#blocks")) return null;
      const { scrollTop, scrollHeight } = scroll;
      const top = anchor.getBoundingClientRect().top;
      // Restoration runs over four frames. Observe beyond its last scroll write.
      for (let frame = 0; frame < 6; frame++) {
        await new Promise(requestAnimationFrame);
        if (
          Math.abs(scroll.scrollTop - (expected ?? scrollTop)) > 1 ||
          scroll.scrollHeight !== scrollHeight ||
          Math.abs(anchor.getBoundingClientRect().top - top) > 1 ||
          anchor !== selection.anchorNode?.parentElement
        ) return null;
      }
      return {
        scrollTop: scroll.scrollTop,
        anchorText: anchor.textContent?.slice(0, 30) ?? "",
        anchorOffset: selection.anchorOffset,
        inEditor: Boolean(document.activeElement?.closest("#blocks")),
      };
    }, expectedTop);
    return Boolean(snapshot);
  }, `stable editor geometry at scrollTop ${expectedTop ?? "before focus"}`, 8000);
  return snapshot;
}

async function headingAction(page, action, title) {
  await page.locator(`#context .toc [aria-label="${action} ${title}"]`).click();
}

async function pasteText(editor, text) {
  await editor.evaluate((node, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

async function saveAndCheck(page, base, expected) {
  const count = base.noteWrites.length;
  await page.locator(".save").click();
  await waitForCondition(() => base.noteWrites.length > count, "captured canonical save");
  assert.equal(base.noteWrites.at(-1).body.body, expected);
}

async function openSearchPassage(page, query) {
  await page.keyboard.press("Control+k");
  const input = page.locator(".q input");
  await input.waitFor();
  await page.getByRole("button", { name: label("en", "searchContent"), exact: true }).click();
  await input.fill(query);
  await input.press("Enter");
  const result = page.locator(".res[role=option][data-note-id='a']");
  await result.waitFor();
  await result.click();
  await page.getByRole("button", { name: label("en", "openPassage"), exact: true }).click();
  await page.locator(".search").waitFor({ state: "hidden" });
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const [mode, body] of [
      ["subtree focus", MAIN_BODY],
      ["nested folds", MAIN_BODY],
      ["focus with mixed lists", MAIN_BODY.replace("root body", "- a\n\n1. b")],
    ]) {
      const focused = mode !== "nested folds";
      for (const action of ["type", "Delete", "Backspace", "paste", "undo/redo"]) {
        await scenario(`Select All + ${action} preserves hidden bytes under ${mode}`, async () => {
          await withPage(browser, { setup(base) { base.notes.get("a").body = body; } }, async ({ page, base }) => {
            await waitForEditor(page);
            await openOutline(page, "en");
            if (focused) {
              await headingAction(page, "Focus", "Alpha");
              for (const name of ["Root", "Beta", "Next"]) await waitForHiddenText(page, name);
              if (body !== MAIN_BODY) {
                assert.equal(await page.locator("#blocks .editor > :is(ul, ol)").count(), 2);
                assert.equal(await page.locator("#blocks .editor > :is(ul, ol):visible").count(), 0);
              }
            } else {
              await headingAction(page, "Collapse", "Deep");
              await headingAction(page, "Collapse", "Alpha");
              await waitForHiddenText(page, "alpha body");
            }
            const editor = page.locator("#blocks .milkdown .editor");
            await editor.getByText(focused ? "alpha body" : "beta body", { exact: true }).click();
            await page.keyboard.press("ControlOrMeta+a");
            const selection = await page.evaluate(() => window.getSelection().toString());
            assert.ok(selection.includes(focused ? "deep body" : "next body"), selection);
            assert.ok(!selection.includes(focused ? "Beta" : "alpha body"));
            let replacement = "X";
            if (action === "paste") {
              replacement = "Pasted";
              await pasteText(editor, replacement);
            } else if (action === "Delete" || action === "Backspace") {
              replacement = "";
              await page.keyboard.press(action);
            } else {
              await page.keyboard.type("X");
            }
            const expected = focused
              ? body.replace("## Alpha\nalpha body\n\n### Deep\ndeep body", replacement ? `## ${replacement}` : "##")
              : body.replace("## Beta\nbeta body\n\n# Next\nnext body", replacement ? `## ${replacement}` : "##");
            if (action === "undo/redo") {
              await saveAndCheck(page, base, expected);
              await editor.getByText("X", { exact: true }).click();
              await page.keyboard.press("ControlOrMeta+z");
              const restored = editor.getByText(focused ? "alpha body" : "beta body", { exact: true });
              await restored.waitFor({ timeout: 3000 });
              await saveAndCheck(page, base, body);
              await restored.click();
              await page.keyboard.press("ControlOrMeta+Shift+z");
            }
            await saveAndCheck(page, base, expected);
          });
        });
      }
      await scenario(`Enter keeps editor focus and insertion point under ${focused ? mode : "a folded heading"}`, async () => {
        await withPage(browser, { setup(base) { base.notes.get("a").body = body; } }, async ({ page, base }) => {
          await waitForEditor(page);
          await openOutline(page, "en");
          await headingAction(page, focused ? "Focus" : "Collapse", "Alpha");
          await waitForHiddenText(page, focused ? "Beta" : "alpha body");
          const editor = page.locator("#blocks .milkdown .editor");
          await editor.getByText(focused ? "alpha body" : "Alpha", { exact: true }).click();
          await page.keyboard.press("End");
          await page.keyboard.press("Enter");
          await page.waitForTimeout(350);
          assert.equal(await editor.evaluate((node) => node === document.activeElement), true);
          await page.keyboard.type("XYZ");
          await saveAndCheck(page, base, body.replace("## Alpha\nalpha body", focused ? "## Alpha\nalpha body\n\nXYZ" : "## Alpha\n\nXYZ\n\nalpha body"));
        });
      });
    }

    await scenario("paste across a hidden section is rejected at the transaction boundary", async () => {
      await withPage(browser, {}, async ({ page, base }) => {
        await waitForEditor(page);
        await openOutline(page, "en");
        await headingAction(page, "Collapse", "Alpha");
        await waitForHiddenText(page, "deep body");
        const editor = page.locator("#blocks .milkdown .editor");
        await editor.getByText("root body", { exact: true }).click();
        await page.keyboard.press("End");
        await page.keyboard.type("!");
        await editor.evaluate((node) => {
          const paragraphs = node.querySelectorAll("p");
          window.getSelection().setBaseAndExtent(paragraphs[0].firstChild, 2, paragraphs[3].firstChild, 2);
        });
        await page.waitForFunction(() => window.getSelection().toString().includes("Beta"));
        await pasteText(editor, "Forbidden");
        await saveAndCheck(page, base, MAIN_BODY.replace("root body", "\nroot body!"));
      });
    });

    await scenario("fold and expand nested headings preserve canonical Markdown and local-only state", async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, base, controls }) => {
        await waitForEditor(page);
        await page.waitForTimeout(500);
        await page.evaluate(() => {
          window.__storageWrites = [];
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            window.__storageWrites.push([String(key), String(value)]);
            return original.call(this, key, value);
          };
          window.__sockets = 0;
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends NativeSocket {
            constructor(...args) {
              window.__sockets += 1;
              super(...args);
            }
          };
          window.__storageSnapshot = Object.fromEntries(
            Array.from({ length: localStorage.length }, (_, index) => {
              const key = localStorage.key(index);
              return [key, localStorage.getItem(key)];
            }),
          );
        });
        controls.mutations.length = 0;

        const initial = await headingState(page);
        assert.deepEqual(
          initial.headings.map((heading) => [heading.tag, heading.text]),
          [
            ["H1", "Root"],
            ["H2", "Alpha"],
            ["H3", "Deep"],
            ["H2", "Beta"],
            ["H1", "Next"],
          ],
        );
        assert.equal(initial.controls.length, 5);
        assert.ok(initial.controls.every((control) => control.expanded === "true"));

        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Alpha" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Deep");
        await waitForHiddenText(page, "alpha body");
        await waitForHiddenText(page, "deep body");
        let state = await headingState(page);
        assert.equal(state.headings.find((heading) => heading.text === "Alpha").visible, true);
        assert.equal(state.headings.find((heading) => heading.text === "Beta").visible, true);
        assert.ok(state.canonicalText.includes("alpha body"));
        assert.ok(state.canonicalText.includes("deep body"));
        assert.equal(
          state.controls.find((control) => control.label?.includes("Alpha")).expanded,
          "false",
        );

        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Root" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Alpha");
        await waitForHiddenText(page, "Beta");
        state = await headingState(page);
        assert.equal(state.headings.find((heading) => heading.text === "Root").visible, true);
        assert.equal(state.headings.find((heading) => heading.text === "Next").visible, true);

        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "expand", { title: "Root" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Alpha", "block");
        await waitForHiddenText(page, "Deep");
        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "expand", { title: "Alpha" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Deep", "block");
        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Deep" })}"]`,
          )
          .focus();
        await page.keyboard.press("Space");
        await waitForHiddenText(page, "deep body");
        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "expand", { title: "Deep" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "deep body", "block");

        const outlineRoot = await openOutline(page, "en");
        const headingButtons = await page.locator(`${outlineRoot} .toc button`).allTextContents();
        assert.deepEqual(headingButtons, ["Root", "Alpha", "Deep", "Beta", "Next"]);
        await page
          .locator(
            `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Beta" })}"]`,
          )
          .focus();
        await page.keyboard.press("Enter");
        await waitForHiddenText(page, "beta body");
        await page
          .locator(
            `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "expand", { title: "Beta" })}"]`,
          )
          .focus();
        await page.keyboard.press("Space");
        await waitForHiddenText(page, "beta body", "block");

        const localOnly = await page.evaluate(() => ({
          writes: window.__storageWrites,
          storage: Object.fromEntries(
            Array.from({ length: localStorage.length }, (_, index) => {
              const key = localStorage.key(index);
              return [key, localStorage.getItem(key)];
            }),
          ),
          snapshot: window.__storageSnapshot,
          sockets: window.__sockets,
        }));
        assert.deepEqual(localOnly.writes, [], "fold/expand must not write localStorage");
        assert.deepEqual(localOnly.storage, localOnly.snapshot, "localStorage remains unchanged");
        assert.equal(localOnly.sockets, 0, "fold/expand must not open Yjs/awareness sockets");
        assert.deepEqual(controls.mutations, [], "fold/expand must not mutate server state");

        // Save with the hidden Alpha/Deep section folded and verify canonical bytes remain intact.
        await page
          .locator(
            `#blocks [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Alpha" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "alpha body");
        const betaBody = page
          .locator("#blocks .milkdown .editor > p")
          .filter({ hasText: "beta body" })
          .first();
        await betaBody.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" folded-save");
        await page.locator(".save").click();
        const hiddenPrefix = MAIN_BODY.slice(0, MAIN_BODY.indexOf("## Beta"));
        await waitForCondition(
          () =>
            base.noteWrites.length === 1 &&
            String(base.noteWrites.at(-1).body.body).includes("beta body folded-save") &&
            String(base.noteWrites.at(-1).body.body).includes(hiddenPrefix),
          "folded save canonical Markdown",
        );
        const written = base.noteWrites.at(-1);
        assert.equal(written.id, "a");
        assert.ok(written.body.body.includes(hiddenPrefix));
        assert.ok(written.body.body.includes("beta body folded-save"));
        const afterSave = await headingState(page);
        assert.ok(afterSave.hiddenBlocks > 0, "folded visibility remains after save");
      });
    });

    await scenario("remote edit inside a folded section preserves fold and focus through save", async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, base }) => {
        await waitForEditor(page);
        const outlineRoot = await openOutline(page, "en");
        await page
          .locator(
            `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Beta" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "beta body");
        await page
          .locator(
            `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Alpha" })}"]`,
          )
          .click();
        await waitForCondition(
          () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
          "focus bar visible",
        );
        await waitForHiddenText(page, "beta body");
        const remoteBody = MAIN_BODY.replace("beta body", "remote beta edit inside folded section");
        base.notes.get("a").body = remoteBody;
        base.notes.get("a").rev += 1;
        await page.locator(".doc[data-note-id='a'] .page-name").first().click();
        await waitForCondition(
          () => page.evaluate(() => Boolean(document.querySelector("#blocks .milkdown .editor"))),
          "same note raw refresh",
        );
        await waitForCondition(
          () =>
            page.evaluate(() =>
              document.querySelector("#blocks .milkdown .editor")?.textContent.includes(
                "remote beta edit inside folded section",
              ),
            ),
          "remote edit rendered",
        );
        await waitForHiddenText(page, "remote beta edit inside folded section");
        const state = await headingState(page);
        assert.equal(state.focusBar, true, "unique remote body edit preserves focus");
        assert.ok(state.focusText.includes("Alpha"));
        assert.ok(!state.headings.find((heading) => heading.text === "Beta").visible);
        const alphaBody = page
          .locator("#blocks .milkdown .editor > p")
          .filter({ hasText: "alpha body" })
          .first();
        await alphaBody.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" local-after-remote");
        await page.locator(".save").click();
        const hiddenSuffix = "## Beta\nremote beta edit inside folded section\n\n# Next\nnext body\n";
        await waitForCondition(
          () =>
            base.noteWrites.length === 1 &&
            String(base.noteWrites.at(-1).body.body).includes("alpha body local-after-remote") &&
            String(base.noteWrites.at(-1).body.body).includes(hiddenSuffix),
          "remote folded save",
        );
        const saved = base.noteWrites.at(-1).body.body;
        assert.ok(saved.includes("alpha body local-after-remote"));
        assert.ok(saved.includes("remote beta edit inside folded section"));
      });
    });

    await scenario("duplicate delete plus body edit drops ambiguous fold and focus", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          setup: (base) => {
            base.notes.get("a").body = "# A\none\n# A\ntwo\n# B\ny\n";
          },
        },
        async ({ page, base }) => {
          await waitForEditor(page);
          const outlineRoot = await openOutline(page, "en");
          await page
            .locator(`${outlineRoot} .toc-row`)
            .nth(0)
            .locator("[data-heading-control='fold']")
            .click();
          await waitForHiddenText(page, "one");
          await page
            .locator(`${outlineRoot} .toc-row`)
            .nth(0)
            .locator("[data-heading-control='focus']")
            .click();
          await waitForCondition(
            () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
            "duplicate focus entered",
          );
          await toggleSourceMode(page, "en", true);
          const nextBody = "# A\ntwo!\n# B\ny\n";
          await page.locator(".source-live textarea").fill(nextBody);
          await waitForCondition(
            () =>
              page.evaluate(
                (root) =>
                  !document.querySelector("[data-heading-focus-bar]") &&
                  [...document.querySelectorAll(`${root} [data-heading-control='fold']`)].every(
                    (control) => control.getAttribute("aria-expanded") === "true",
                  ),
                outlineRoot,
              ),
            "ambiguous fold and focus dropped",
          );
          await page.locator(".save").click();
          await waitForCondition(() => base.noteWrites.length === 1, "ambiguous edit saved");
          assert.equal(base.noteWrites.at(-1).body.body, nextBody);
          await toggleSourceMode(page, "en", false);
          await waitForEditor(page);
          const after = await headingState(page);
          assert.equal(after.focusBar, false);
          assert.equal(after.hiddenBlocks, 0);
          assert.deepEqual(
            after.headings.map((heading) => [heading.text, heading.visible]),
            [
              ["A", true],
              ["B", true],
            ],
          );
        },
      );
    });

    await scenario("subtree focus TOC breadcrumbs and Back restore caret and scroll", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          setup: (base) => {
            base.notes.get("a").body = tallBody();
          },
        },
        async ({ page }) => {
          await waitForEditor(page);
          const outlineRoot = await openOutline(page, "en");
          const scroll = page.locator("#main .scroll");
          await scroll.evaluate((node) => {
            node.scrollTop = 260;
          });
          const target = page
            .locator("#blocks .milkdown .editor > p")
            .filter({ hasText: "alpha paragraph 2" })
            .first();
          await target.scrollIntoViewIfNeeded();
          await target.click();
          await page.keyboard.press("Home");
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("ArrowRight");
          const before = await stableCaretSnapshot(page);
          assert.ok(before.scrollTop >= 0);
          assert.equal(before.inEditor, true);
          await page
            .locator(
              `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Deep" })}"]`,
            )
            .evaluate((node) => node.click());
          await waitForCondition(
            () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
            "Deep focus bar",
          );
          const focused = await headingState(page);
          assert.ok(focused.focusBar);
          assert.ok(focused.focusText.includes("Root"));
          assert.ok(focused.focusText.includes("Alpha"));
          assert.ok(focused.focusText.includes("Deep"));
          assert.ok(focused.focusText.includes(label("en", "exit")));
          assert.equal(
            focused.headings.find((heading) => heading.text === "Deep").visible,
            true,
          );
          assert.equal(
            focused.headings.find((heading) => heading.text === "Root").visible,
            false,
          );
          assert.equal(
            focused.headings.find((heading) => heading.text === "Beta").visible,
            false,
          );
          await page
            .locator("[data-heading-focus-bar] .heading-focus-crumb")
            .filter({ hasText: "Alpha" })
            .click();
          await waitForCondition(
            () => page.evaluate(() => document.querySelector("[data-heading-focus-bar]")?.textContent.includes("Alpha")),
            "ancestor focus",
          );
          let ancestorState = await headingState(page);
          assert.equal(
            ancestorState.headings.find((heading) => heading.text === "Root").visible,
            false,
          );
          assert.equal(
            ancestorState.headings.find((heading) => heading.text === "Alpha").visible,
            true,
          );
          await page.locator("[data-heading-focus-bar] .heading-focus-back").click();
          await waitForCondition(
            () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
            "focus exit",
          );
          const after = await stableCaretSnapshot(page, before.scrollTop);
          assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 1, `scroll restored ${JSON.stringify({ before, after })}`);
          assert.equal(after.anchorText, before.anchorText, "caret text restored");
          assert.equal(after.anchorOffset, before.anchorOffset, "caret offset restored");
          assert.equal(after.inEditor, true);
          const restored = await headingState(page);
          assert.equal(restored.focusBar, false);
          assert.ok(restored.headings.every((heading) => heading.visible));
        },
      );
    });

    await scenario("deleting a focused heading exits focus without losing unsaved draft", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          setup: (base) => {
            base.notes.get("a").body =
              "# Keep\nkeep body\n\n## Focus Me\nfocused body\n\n## Tail\ntail body\n";
          },
        },
        async ({ page, base }) => {
          await waitForEditor(page);
          const outlineRoot = await openOutline(page, "en");
          await page
            .locator(
              `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Focus Me" })}"]`,
            )
            .click();
          await waitForCondition(
            () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
            "focus target",
          );
          await toggleSourceMode(page, "en", true);
          const draft = "# Keep\nkeep body\n\n## Tail\ntail body\n\nUnsaved draft survives.\n";
          await page.locator(".source-live textarea").fill(draft);
          await waitForCondition(
            () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
            "focus exits when heading deleted",
          );
          assert.equal(await page.locator(".source-live textarea").inputValue(), draft);
          assert.equal(await page.locator(".save").getAttribute("data-dirty"), "true");
          await page.locator(".save").click();
          await waitForCondition(() => base.noteWrites.length === 1, "draft saved");
          assert.equal(base.noteWrites.at(-1).body.body, draft);
          await toggleSourceMode(page, "en", false);
          await waitForEditor(page);
          const restored = await headingState(page);
          assert.equal(restored.focusBar, false);
          assert.ok(restored.headings.every((heading) => heading.visible));
          assert.ok(restored.canonicalText.includes("Unsaved draft survives."));
        },
      );
    });

    for (const [anchor, prose, kind] of [
      ["alpha-1", "Leading prose", "prose"],
      ["alpha-1", "Intro\n=====", "Setext heading"],
      ["alpha-1", "> # Quoted", "quoted heading"],
      ["alpha-1", "---\ntitle: Example\n# Alpha\n---", "YAML frontmatter"],
      ["alpha-1", "\uFEFF---\r\ntitle: Example\r\n# Alpha\r\n...", "YAML frontmatter with an ellipsis closer"],
      ["alpha-2", "---\ntitle: Example\n# Alpha", "unclosed YAML frontmatter"],
      ["introduction", "Leading prose", "prose"],
    ]) {
      await scenario(`citation ${anchor} after ${kind} reveals and scrolls past unrelated focus`, async () => {
        const body = `${prose}\n\n# Root\n\n## Alpha\n\n${"spacer\n\n".repeat(50)}## Alpha\n\nSecond passage\n\n# Next\n\nnext body\n`;
        await withPage(browser, { setup(base) { base.notes.get("a").body = body; } }, async ({ page, base, controls }) => {
          await waitForEditor(page);
          const passage = anchor === "introduction" ? prose : "Second passage";
          controls.searchCitations = [{
            id: "a", title: "Page a", score: 1, snippet: passage, passage,
            revision: base.notes.get("a").rev, anchor, heading: anchor === "introduction" ? "Introduction" : "Alpha",
            start_line: 1, end_line: 1, citation_id: "a-citation", content_hash: "synthetic",
            model_version: "synthetic", retrieval: ["lexical"], url: "/?note=a",
          }];
          await openOutline(page, "en");
          await headingAction(page, "Collapse", "Root");
          await waitForHiddenText(page, "Second passage");
          await headingAction(page, "Focus", "Next");
          await waitForHiddenText(page, kind === "prose" ? prose : "Root");
          await openSearchPassage(page, passage);
          await page.locator("[data-heading-focus-bar]").waitFor({ state: "hidden", timeout: 3000 });
          const target = anchor === "introduction"
            ? page.locator("#blocks p").filter({ hasText: prose })
            : page.locator("#blocks h2").nth(1);
          await waitForCondition(() => target.evaluate((el) => {
            const bounds = document.querySelector("#main .scroll").getBoundingClientRect();
            const rect = el.getBoundingClientRect();
            return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          }), "canonical target in viewport");
        });
      });
    }

    await scenario("legacy rows clear focus and suppress controls and shortcuts", async () => {
      await withPage(browser, {}, async ({ page }) => {
        await waitForEditor(page);
        await openOutline(page, "en");
        await headingAction(page, "Focus", "Alpha");
        await waitForHiddenText(page, "Beta");
        const toggle = async () => {
          await page.locator("[aria-label='Page menu']:visible").first().click();
          await page.getByRole("switch", { name: "Continuous editing" }).click();
          await page.keyboard.press("Escape");
        };
        await toggle();
        await page.locator("#blocks .blk").first().waitFor();
        assert.equal(await page.locator("#blocks .blk:visible").count(), 10);
        assert.equal(await page.locator("#context .toc-heading-link").count(), 5);
        assert.equal(await page.locator("[data-heading-control], [data-heading-focus-bar]").count(), 0);
        await page.keyboard.press("Alt+Shift+f");
        assert.equal(await page.locator("[data-heading-focus-bar]").count(), 0);
        await toggle();
        await waitForEditor(page);
        await waitForHiddenText(page, "Beta", "block");
        assert.equal(await page.locator("[data-heading-focus-bar]").count(), 0);
      });
    });

    await scenario("search and TOC jumps reveal folded ancestors and exit out-of-subtree focus", async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, base, controls }) => {
        await waitForEditor(page);
        controls.searchCitations = [
          {
            id: "a",
            title: "Page a",
            score: 1,
            snippet: "beta body",
            passage: "beta body",
            revision: base.notes.get("a").rev,
            anchor: "beta",
            heading: "Beta",
            start_line: 8,
            end_line: 8,
            citation_id: "a-citation",
            content_hash: "synthetic",
            model_version: "synthetic",
            retrieval: ["lexical"],
            url: "/?note=a",
          },
        ];
        const outlineRoot = await openOutline(page, "en");
        await page
          .locator(
            `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Root" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Beta");
        await page
          .locator(
            `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Next" })}"]`,
          )
          .click();
        await waitForCondition(
          () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
          "Next focus",
        );
        let state = await headingState(page);
        assert.equal(state.headings.find((heading) => heading.text === "Next").visible, true);
        assert.equal(state.headings.find((heading) => heading.text === "Beta").visible, false);
        await openSearchPassage(page, "beta");
        await waitForCondition(
          () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
          "search jump exits focus",
        );
        await waitForCondition(
          () => page.evaluate(() => {
            const editor = document.querySelector("#blocks .milkdown .editor");
            const beta = [...(editor?.children ?? [])].find(
              (node) => node.matches("h2") && node.textContent?.trim() === "Beta",
            );
            const scroll = document.querySelector("#main .scroll")?.getBoundingClientRect();
            const rect = beta?.getBoundingClientRect();
            return Boolean(
              beta &&
                beta.getClientRects().length > 0 &&
                scroll &&
                rect &&
                rect.bottom > scroll.top &&
                rect.top < scroll.bottom,
            );
          }),
          "search jump reveals Beta in viewport",
        );
        state = await headingState(page);
        assert.equal(state.focusBar, false);
        assert.equal(state.headings.find((heading) => heading.text === "Beta").visible, true);
        assert.equal(
          await page
            .locator(
              `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Root" })}"]`,
            )
            .getAttribute("aria-expanded"),
          "true",
        );
        await page
          .locator(
            `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Next" })}"]`,
          )
          .click();
        await waitForCondition(
          () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
          "focus Next before TOC jump",
        );
        await page
          .locator(
            `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Root" })}"]`,
          )
          .click();
        await waitForHiddenText(page, "Beta");
        await page
          .locator(`${outlineRoot} .toc-heading-link`)
          .filter({ hasText: "Beta" })
          .click();
        await page.locator(".source-live textarea").waitFor();
        await waitForCondition(
          () =>
            page.evaluate(() => {
              const node = document.querySelector(".source-live textarea");
              return (
                node === document.activeElement &&
                node.value.slice(node.selectionStart, node.selectionEnd) === "## Beta"
              );
            }),
          "TOC jump focuses exact heading in source",
        );
        await waitForCondition(
          () =>
            page.evaluate(
              (root) =>
                !document.querySelector("[data-heading-focus-bar]") &&
                document
                  .querySelector(`${root} [data-heading-control='fold'][data-heading-id*=":Root"]`)
                  ?.getAttribute("aria-expanded") === "true",
              outlineRoot,
            ),
          "TOC jump reveals folded ancestor and exits focus",
        );
        await toggleSourceMode(page, "en", false);
        await waitForEditor(page);
        const finalState = await headingState(page);
        assert.equal(finalState.focusBar, false);
        assert.ok(finalState.headings.every((heading) => heading.visible));
      });
    });

    await scenario("note, workspace, session and access changes clear fold and focus state", async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, controls }) => {
        await waitForEditor(page);
        const outlineRoot = await openOutline(page, "en");
        const setState = async () => {
          await page
            .locator(
              `${outlineRoot} [data-heading-control='fold'][aria-label="${label("en", "collapse", { title: "Alpha" })}"]`,
            )
            .click();
          await waitForHiddenText(page, "alpha body");
          await page
            .locator(
              `${outlineRoot} [data-heading-control='focus'][aria-label="${label("en", "focus", { title: "Next" })}"]`,
            )
            .click();
          await waitForCondition(
            () => page.evaluate(() => Boolean(document.querySelector("[data-heading-focus-bar]"))),
            "focus set before context change",
          );
        };
        const assertCleared = async (context) => {
          await waitForCondition(
            () =>
              page.evaluate((root) => {
                const bar = document.querySelector("[data-heading-focus-bar]");
                const controls = [...document.querySelectorAll(`${root} [data-heading-control='fold']`)];
                return (
                  !bar &&
                  controls.length > 0 &&
                  controls.every((control) => control.getAttribute("aria-expanded") === "true")
                );
              }, outlineRoot),
            `${context} clears fold and focus`,
          );
        };
        await setState();
        await page.locator(".doc[data-note-id='b'] .page-name").first().click();
        await waitForCondition(
          () => page.evaluate(() => document.querySelector("#note-title")?.value === "Second page"),
          "note switch",
        );
        await waitForEditor(page);
        await assertCleared("note switch");
        await page.locator(".doc[data-note-id='a'] .page-name").first().click();
        await waitForCondition(
          () => page.evaluate(() => document.querySelector("#note-title")?.value === "Page a"),
          "return to first note",
        );
        await waitForEditor(page);
        await assertCleared("returning note switch");

        await setState();
        await page.locator(".ws-trigger:visible").first().click();
        await page.locator(".ws-menu .ws-item").filter({ hasText: "Beta" }).click();
        await page.locator(".doc[data-note-id='c'] .page-name").first().waitFor();
        await page.locator(".doc[data-note-id='c'] .page-name").first().click();
        await waitForCondition(
          () => page.evaluate(() => document.querySelector("#note-title")?.value === "Workspace beta page"),
          "workspace switch note",
        );
        await waitForEditor(page);
        await waitForCondition(
          () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
          "workspace switch clears focus",
        );
        assert.ok(
          await page
            .locator("#blocks [data-heading-control='fold']")
            .evaluateAll((nodes) => nodes.every((node) => node.getAttribute("aria-expanded") === "true")),
        );
        await page.locator(".ws-trigger:visible").first().click();
        await page.locator(".ws-menu .ws-item").filter({ hasText: "Alpha" }).click();
        await page.locator(".doc[data-note-id='a'] .page-name").first().waitFor();
        await page.locator(".doc[data-note-id='a'] .page-name").first().click();
        await waitForEditor(page);
        await openOutline(page, "en");
        await assertCleared("workspace round trip");

        await setState();
        await page.locator(".account-strip button.account:visible").first().click();
        await page.locator(".pop.account-menu .it.del").click();
        await page.locator("input[name='password']").waitFor();
        await page.locator("input[name='username']").fill("owner");
        await page.locator("input[name='password']").fill("synthetic-password-123");
        await page.locator("button[type='submit']").click();
        await page.locator("#app").waitFor();
        await page.locator(".doc[data-note-id='a'] .page-name").first().click();
        await waitForEditor(page);
        await openOutline(page, "en");
        await assertCleared("session change");

        await setState();
        controls.permissions = { read: true, write: false };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          () =>
            page.evaluate(
              (root) =>
                !document.querySelector("[data-heading-focus-bar]") &&
                [...document.querySelectorAll(`${root} [data-heading-control='fold']`)].every(
                  (control) => control.getAttribute("aria-expanded") === "true",
                ),
              outlineRoot,
            ),
          "write access loss clears fold/focus",
        );
        controls.permissions = { read: false, write: false };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
          "read access loss clears focus",
        );
      });
    });

    await scenario("responsive light/dark EN/KO layouts have clean touch targets and no overflow", async () => {
      const sampleBody =
        "# Root\nroot body\n\n## Alpha\n한국어 본문이 있는 섹션입니다.\n\n### Deep\ndeep body\n\n## A very long heading title that wraps cleanly on narrow screens\nlong body text\n";
      for (const width of [1440, 390]) {
        for (const theme of ["light", "dark"]) {
          for (const lang of ["en", "ko"]) {
            await withPage(
              browser,
              {
                width,
                lang,
                theme,
                setup: (base) => {
                  base.notes.get("a").body = sampleBody;
                },
              },
              async ({ page }) => {
                await waitForEditor(page);
                const layout = await page.evaluate(
                  ({ language }) => {
                    const buttons = [...document.querySelectorAll("#blocks [data-heading-control='fold']")];
                    const label = buttons[0]?.getAttribute("aria-label") ?? "";
                    const firstHeading = document.querySelector("#blocks .milkdown .editor > h1");
                    const firstButton = buttons[0]?.getBoundingClientRect();
                    const headingRect = firstHeading?.getBoundingClientRect();
                    const pageStyle = getComputedStyle(document.querySelector(".page"));
                    return {
                      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
                      label,
                      pagePaddingLeft: pageStyle.paddingLeft,
                      controls: buttons.map((button) => {
                        const rect = button.getBoundingClientRect();
                        return { width: rect.width, height: rect.height, left: rect.left, right: rect.right };
                      }),
                      overlap:
                        firstButton && headingRect ? firstButton.right > headingRect.left + 1 : true,
                      theme: document.documentElement.dataset.theme,
                      lang: document.documentElement.lang,
                      language,
                    };
                  },
                  { language: lang },
                );
                assert.equal(layout.overflow, true, `no overflow ${width} ${theme} ${lang}`);
                assert.equal(layout.theme, theme);
                assert.equal(layout.lang, lang);
                assert.equal(
                  layout.label,
                  label(lang, "collapse", { title: "Root" }),
                  "localized fold label",
                );
                assert.equal(layout.overlap, false, "fold control does not overlap heading text");
                for (const control of layout.controls) {
                  if (width === 390) {
                    assert.ok(control.width >= 43.5 && control.height >= 43.5, "mobile fold target");
                  } else {
                    assert.ok(control.width >= 27 && control.height >= 27, "desktop fold target");
                  }
                  assert.ok(control.left >= 0 && control.right <= width + 1, "control in viewport");
                }
                const outlineRoot = await openOutline(page, lang);
                const outlineOverflow = await page.evaluate(
                  ({ root }) => {
                    const node = document.querySelector(root);
                    const rect = node?.getBoundingClientRect();
                    return {
                      doc: document.documentElement.scrollWidth <= innerWidth + 1,
                      nodeWidth: node ? node.scrollWidth <= node.clientWidth + 1 : false,
                      inView: Boolean(rect && rect.left >= -1 && rect.right <= innerWidth + 1),
                    };
                  },
                  { root: outlineRoot },
                );
                assert.equal(outlineOverflow.doc, true, `outline no document overflow ${width}`);
                assert.equal(outlineOverflow.inView, true, `outline in viewport ${width}`);
                const actions = page.locator(`${outlineRoot} [data-heading-control]`);
                for (let index = 0; index < (await actions.count()); index += 1) {
                  const box = await actions.nth(index).boundingBox();
                  if (!box) continue;
                  if (width === 390) {
                    assert.ok(box.width >= 43.5 && box.height >= 43.5, "mobile TOC action target");
                  }
                }
                await page
                  .locator(
                    `${outlineRoot} [data-heading-control='focus'][aria-label="${label(lang, "focus", { title: "Alpha" })}"]`,
                  )
                  .click();
                await page.locator("[data-heading-focus-bar]").waitFor();
                const focusLayout = await page.evaluate(
                  ({ language }) => {
                    const bar = document.querySelector("[data-heading-focus-bar]");
                    const back = bar?.querySelector(".heading-focus-back");
                    const barRect = bar?.getBoundingClientRect();
                    const backRect = back?.getBoundingClientRect();
                    return {
                      overflow: document.documentElement.scrollWidth <= innerWidth + 1,
                      barInView: Boolean(
                        barRect && barRect.left >= -1 && barRect.right <= innerWidth + 1,
                      ),
                      barText: bar?.textContent ?? "",
                      exitLabel: back?.textContent?.trim() ?? "",
                      backHeight: backRect?.height ?? 0,
                      backInView: Boolean(
                        backRect && backRect.left >= -1 && backRect.right <= innerWidth + 1,
                      ),
                      language,
                    };
                  },
                  { language: lang },
                );
                assert.equal(focusLayout.overflow, true);
                assert.equal(focusLayout.barInView, true);
                assert.equal(focusLayout.backInView, true);
                assert.ok(focusLayout.barText.includes(label(lang, "exit")));
                assert.equal(focusLayout.exitLabel, label(lang, "exit"));
                if (width === 390) assert.ok(focusLayout.backHeight >= 43.5);
                await page.locator("[data-heading-focus-bar] .heading-focus-back").click();
                await waitForCondition(
                  () => page.evaluate(() => !document.querySelector("[data-heading-focus-bar]")),
                  "focus exit in responsive layout",
                );
                await page.screenshot({
                  path: `${outputDir}/${width}-${theme}-${lang}.png`,
                });
              },
            );
          }
        }
      }
    });

    await scenario("embedded template editor stays isolated from workspace fold/focus controls", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          setup: (_base, controls) => {
            controls.templates = [
              {
                id: "11111111-1111-4111-8111-111111111111",
                rev: 1,
                name: "Heading template",
                description: "Template isolation",
                title_pattern: "{{title}}",
                body: "# Template heading\n\ntemplate body\n\n## Template child\n\nchild body\n",
                icon: "",
                cover: "",
                properties: {},
                collection_ids: [],
                created: "2026-01-01T00:00:00Z",
                updated: "2026-01-01T00:00:00Z",
                issues: [],
              },
            ];
          },
        },
        async ({ page }) => {
          await waitForEditor(page);
          await page.evaluate(() => {
            window.__flusher = window.wikiFlushBlock;
            window.__workspaceCanvas = document.getElementById("blocks");
          });
          await page.locator(".nt-newpage-trigger:visible").first().click();
          await page.locator(".nt-menu-manage").click();
          await page.locator(".nt-dialog").waitFor();
          await page.locator(".nt-template-listitem").first().click();
          await page.locator(".nt-dialog .nt-detail-body .rich-segment").waitFor();
          const isolation = await page.evaluate(() => ({
            dialogControls: document.querySelectorAll(".nt-dialog [data-heading-control]").length,
            dialogFoldCanvas: document.querySelectorAll(".nt-dialog .heading-fold-canvas").length,
            dialogButtons: document.querySelectorAll(".nt-dialog .heading-fold-button").length,
            dialogBodyText:
              document.querySelector(".nt-dialog .nt-detail-body .milkdown .editor")?.textContent ?? "",
            blocksCount: document.querySelectorAll("#blocks").length,
            sameFlusher: window.wikiFlushBlock === window.__flusher,
            sameCanvas: document.getElementById("blocks") === window.__workspaceCanvas,
          }));
          assert.equal(isolation.dialogControls, 0);
          assert.equal(isolation.dialogFoldCanvas, 0);
          assert.equal(isolation.dialogButtons, 0);
          assert.ok(isolation.dialogBodyText.includes("Template heading"));
          assert.ok(isolation.dialogBodyText.includes("Template child"));
          assert.equal(isolation.blocksCount, 1);
          assert.equal(isolation.sameFlusher, true);
          assert.equal(isolation.sameCanvas, true);
          await page.locator(".nt-dialog-close").click();
          await page.locator(".nt-dialog").waitFor({ state: "hidden" });
          await waitForEditor(page);
        },
      );
    });
  } finally {
    await browser.close();
  }
  const report = { ...stats, results, pass: stats.failed === 0 && stats.uncaughtErrors === 0 };
  writeFileSync(`${outputDir}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
  assert.equal(stats.failed, 0, "all heading fold/focus scenarios pass");
  assert.equal(stats.uncaughtErrors, 0, "no uncaught page errors");
  assert.equal(stats.unexpectedConsoleErrors, 0, "no unexpected console errors");
  assert.equal(stats.externalRequests, 0, "no external requests");
  assert.equal(stats.cspViolations, 0, "no CSP violations");
}

await main();
