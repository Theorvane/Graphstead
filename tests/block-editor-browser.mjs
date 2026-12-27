/** Isolated UI regressions, without claiming real-service persistence coverage.
 * Install playwright externally, then set GRAPHSTEAD_PLAYWRIGHT_MODULE to its entry
 * and GRAPHSTEAD_CHROMIUM to a local Chromium executable before running this file.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
const frontend = fileURLToPath(new URL("../frontend/", import.meta.url));
const bundle = await build({
  stdin: {
    contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { Blocks } from "./presentation/blocks";
      import "../app/static/tokens.css";
      import "../app/static/components.css";
      import "../app/static/workspace.css";
      import "../app/static/integration.css";
      function App() {
        const [raw, setRaw] = useState(""), [key, setKey] = useState(0);
        window.testRaw = raw;
        window.testKey = key;
        window.loadNote = value => { setRaw(value); setKey(key + 1); return key + 1; };
        const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
        const preview = value => {
          const lines = value.trimEnd().split(String.fromCharCode(10)), fence = String.fromCharCode(96).repeat(3);
          if (lines[0].startsWith(fence) && lines.at(-1).trim() === fence)
            return "<pre><code>" + escape(lines.slice(1, -1).join(String.fromCharCode(10)).replaceAll(String.fromCharCode(13), "")) + "</code></pre>";
          return "<p>" + escape(value) + "</p>";
        };
        const api = async (_, options) => ({ html: options.body.blocks.map(preview) });
        return <div className="page"><Blocks key={key} raw={raw} setRaw={setRaw} api={api} documentKey={String(key)} /></div>;
      }
      createRoot(document.getElementById("fixture-root")).render(<App />);
    `,
    resolveDir: frontend,
    loader: "tsx",
  },
  bundle: true,
  write: false,
  outdir: "/bundle",
  entryNames: "editor",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
});
const assets = new Map(bundle.outputFiles.map(file => [file.path.split("/").at(-1), file.contents]));
const server = createServer((request, response) => {
  const name = request.url.slice(1);
  if (!name) {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end('<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/editor.css"><style>#fixture-root{height:100vh;overflow:auto}</style><div id="fixture-root"></div><script src="/editor.js"></script>');
  } else if (assets.has(name)) {
    response.setHeader("Content-Type", name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
    response.end(assets.get(name));
  } else response.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
let checks = 0;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.GRAPHSTEAD_CHROMIUM });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => console.error(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => typeof window.loadNote === "function");
  const editor = page.locator('[contenteditable="true"]');
  const body = page.locator("[data-block-body] p");
  const source = () => page.evaluate(() => window.testRaw);
  async function focusedEditor() {
    await editor.waitFor();
    await page.waitForFunction(() => {
      const node = document.querySelector('[contenteditable="true"]');
      return node && (node === document.activeElement || node.contains(document.activeElement));
    });
  }
  const check = (name, condition) => { assert.ok(condition, name); checks++; console.log(`PASS ${name}`); };
  async function load(raw) {
    const key = await page.evaluate(value => window.loadNote(value), raw);
    await page.waitForFunction(key => window.testKey === key, key);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (raw.trim()) await page.waitForFunction(() => [...document.querySelectorAll("[data-block-body]")].some(node => node.textContent && node.textContent !== "…"));
    else await editor.waitFor();
  }
  async function blankClick() {
    const rect = await page.locator("#blocks").boundingBox();
    await page.mouse.click(rect.x + rect.width - 10, rect.y + rect.height - 10);
    await focusedEditor();
  }
  async function selectAcross(first, last) {
    const points = await page.evaluate(([first, last]) => {
      const nodes = document.querySelectorAll("[data-block-body] p");
      function point(index, offset) {
        const range = document.createRange();
        range.setStart(nodes[index].firstChild, offset); range.collapse(true);
        const rect = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y + rect.height / 2 };
      }
      return [point(first, 1), point(last, 8)];
    }, [first, last]);
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    await page.mouse.move(points[1].x, points[1].y, { steps: 12 });
    await page.waitForFunction(() => !window.getSelection().isCollapsed);
    await page.mouse.up();
  }

  if (!process.env.GRAPHSTEAD_M2_ONLY) {
  await load("First paragraph.\n\nSecond paragraph.");
  await body.first().click(); await focusedEditor();
  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "detached" });
  check("Escape exits the editor despite ProseMirror preventDefault", await editor.count() === 0);

  await body.first().click(); await focusedEditor();
  await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("/heading");
  await page.locator(".milkdown-slash-menu").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  check("first Escape cancels slash menu and preserves editor", await editor.count() === 1);
  await page.keyboard.press("Escape"); await editor.waitFor({ state: "detached" });
  check("next Escape exits after slash cancellation", await editor.count() === 0);

  await load("First paragraph.\n\nSecond paragraph.");
  await page.getByRole("button", { name: "Text block actions" }).first().click();
  await page.getByRole("menuitem", { name: "Delete block" }).click();
  check("menu delete does not activate a stale slice", await editor.count() === 0 && !(await source()).includes("First"));
  await load("First paragraph.\n\nSecond paragraph.");
  await page.getByRole("button", { name: "Text block actions" }).first().click();
  await page.getByRole("menuitem", { name: "Move down" }).click();
  check("menu move does not activate a stale slice", await editor.count() === 0 && (await source()).startsWith("Second paragraph."));

  for (const last of [0, 1]) {
    const raw = "First paragraph.\n\nSecond paragraph.";
    await load(raw); await selectAcross(0, last);
    check(`drag selection across ${last + 1} blocks remains selected`, await page.evaluate(() => !window.getSelection().isCollapsed));
    check(`drag selection across ${last + 1} blocks preserves source and preview`, await source() === raw && await editor.count() === 0);
  }

  await load("First paragraph.\n\nSecond paragraph.");
  const start = await body.first().boundingBox();
  const blank = await page.locator("#blocks").boundingBox();
  await page.mouse.move(start.x + 10, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(blank.x + blank.width - 10, blank.y + blank.height - 10, { steps: 12 });
  await page.mouse.up();
  check("drag ending in blank body preserves selection and source", await page.evaluate(() => !window.getSelection().isCollapsed) && await source() === "First paragraph.\n\nSecond paragraph." && await editor.count() === 0);

  await load("First paragraph.");
  await blankClick(); await focusedEditor();
  for (let i = 0; i < 3; i++) await blankClick();
  check("repeated blank clicks preserve bytes and reuse one editor", await source() === "First paragraph." && await editor.count() === 1);
  await page.keyboard.type("Added");
  await page.waitForFunction(() => window.testRaw === "First paragraph.\n\nAdded");
  check("first input inserts exactly one separator", await source() === "First paragraph.\n\nAdded");
  await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.press("Backspace");
  await page.waitForFunction(() => window.testRaw === "First paragraph.");
  check("clearing pending insertion removes its separator", await source() === "First paragraph.");
  await page.keyboard.press("Escape");
  await blankClick(); await focusedEditor();
  check("abandoning and reopening an empty insertion preserves bytes", await source() === "First paragraph.");

  await load("First paragraph.\n\n");
  await page.locator(".addblk").click(); await focusedEditor();
  await page.keyboard.type("Added");
  await page.waitForFunction(() => window.testRaw === "First paragraph.\n\nAdded");
  check("insertion reuses existing trailing separators", await source() === "First paragraph.\n\nAdded");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.matches('.blk[data-start="18"]'));
  check("Escape returns focus to the inserted block after its separator", await page.evaluate(() => document.activeElement?.getAttribute("data-start") === "18"));

  await load("First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.");
  await body.nth(1).click(); await focusedEditor();
  await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.press("Backspace");
  await page.waitForFunction(() => !window.testRaw.includes("Middle"));
  await page.locator(".addblk").click(); await focusedEditor();
  await page.keyboard.type("Appended");
  await page.waitForFunction(() => window.testRaw.endsWith("Last paragraph.\n\nAppended"));
  check("add block appends after clearing a middle block", (await source()).endsWith("Last paragraph.\n\nAppended"));

  for (const drift of [6, 10]) {
    await load("First paragraph.");
    await body.first().evaluate((node, drift) => {
      const rect = node.getBoundingClientRect();
      const init = { bubbles: true, pointerId: 1, pointerType: "touch", clientX: rect.x + 10, clientY: rect.y + 5 };
      node.dispatchEvent(new PointerEvent("pointerdown", init));
      node.dispatchEvent(new PointerEvent("pointerup", { ...init, clientX: init.clientX + drift }));
      node.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: init.clientX + drift, clientY: init.clientY }));
    }, drift);
    await focusedEditor();
    check(`touch tap drifting ${drift}px opens the block`, await editor.count() === 1);
  }

  await load(""); await blankClick();
  check("blank click focuses the existing empty-document editor", await editor.evaluate(node => node === document.activeElement));

  await load("\ufeff  \r\n\r\n");
  await blankClick(); await page.keyboard.press("Escape");
  await blankClick(); await focusedEditor(); await page.keyboard.type("Blank");
  await page.waitForFunction(() => window.testRaw === "\ufeffBlank  \r\n\r\n");
  check("reopening a blank document preserves BOM and whitespace anchors", await source() === "\ufeffBlank  \r\n\r\n");

  for (const fallback of [true, false]) {
    await load("First paragraph.");
    await page.evaluate(fallback => {
      window.savedRangeFromPoint ??= document.caretRangeFromPoint.bind(document);
      if (!("savedPositionFromPoint" in window))
        window.savedPositionFromPoint = document.caretPositionFromPoint?.bind(document);
      document.caretRangeFromPoint = undefined;
      document.caretPositionFromPoint = fallback ? (x, y) => {
        const range = window.savedRangeFromPoint(x, y);
        return range && { offsetNode: range.startContainer, offset: range.startOffset };
      } : undefined;
    }, fallback);
    await body.first().click(); await focusedEditor();
    check(`caret activation works with ${fallback ? "position fallback" : "no point API"}`, await editor.count() === 1);
  }
  await page.evaluate(() => {
    document.caretRangeFromPoint = window.savedRangeFromPoint;
    document.caretPositionFromPoint = window.savedPositionFromPoint;
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const lossless of [false, true]) {
      const before = lossless ? "\ufeffBefore Cafe\u0301 한국어." : "Before.";
      const after = lossless ? "[[Synthetic target|별]]\r\n" : "After.";
      const gap = lossless ? "\r\n\r\n" : "\n\n";
      const active = "Alpha\n\nBeta";
      for (const [command, expected] of [
        ["Delete block", before + gap + gap + after],
        ["Move up", (lossless ? "\ufeff" : "") + active + gap + before.replace(/^\ufeff/, "") + gap + after],
        ["Move down", before + gap + after.replace(/\r\n$/, "") + gap + active + (lossless ? "\r\n" : "")],
      ]) {
        await load(before + gap + "Original." + gap + after);
        await page.locator('.blk:not([data-t="raw"]) [data-block-body]').nth(1).click(); await focusedEditor();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type("Alpha");
        await page.keyboard.press("Enter");
        await page.keyboard.type("Beta");
        await page.waitForFunction(() => window.testRaw.includes("Alpha\n\nBeta"));
        await page.locator(".blk.edit .kind").click();
        await page.getByRole("menuitem", { name: command, exact: true }).click();
        check(`${width}px active multiparagraph ${command}, lossless=${lossless}`, await source() === expected && await editor.count() === 0);
      }
    }
    await load("Original.");
    await body.first().click(); await focusedEditor();
    await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("Alpha");
    await page.keyboard.press("Enter"); await page.keyboard.type("Beta");
    await page.locator(".blk.edit .kind").click();
    check(`${width}px active last row cannot move into its internal paragraph`, await page.getByRole("menuitem", { name: "Move down", exact: true }).getAttribute("aria-disabled") === "true");
    await page.keyboard.press("Escape");
    for (const ending of ["", "\n", "\n\n", "\n\n\n\n", "\r\n", "\r\n\r\n"]) {
      for (const added of ["Added", "Alpha\n\nBeta"]) {
        const eol = ending.startsWith("\r") ? "\r\n" : "\n";
        const prefix = "Before." + eol.repeat(2);
        await load(prefix + "Existing." + ending);
        await page.locator(".addblk").click(); await focusedEditor();
        for (const [index, paragraph] of added.split("\n\n").entries()) {
          if (index) await page.keyboard.press("Enter");
          await page.keyboard.type(paragraph);
        }
        const gap = ending.endsWith(eol.repeat(2)) ? ending : eol.repeat(2);
        await page.locator(".blk.edit .kind").click();
        await page.getByRole("menuitem", { name: "Move up", exact: true }).click();
        const moved = prefix + added + gap + "Existing.";
        check(`${width}px pending insertion moves up with a separate seam ${JSON.stringify(ending)} ${added}`, await source() === moved);
        // Once the session closes, each parsed paragraph is an ordinary row.
        // Move Existing up, then down, across the EOF seam without losing bytes.
        await page.locator(".blk .kind").last().click();
        await page.getByRole("menuitem", { name: "Move up", exact: true }).click();
        await page.locator(".blk .kind").nth(added.includes("Beta") ? 2 : 1).click();
        await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
        check(`${width}px EOF seam roundtrip preserves bytes ${JSON.stringify(ending)} ${added}`, await source() === moved);
      }
    }
    await load("Existing.");
    await page.locator(".addblk").click(); await focusedEditor(); await page.keyboard.type("Added");
    await page.locator(".blk.edit .kind").click();
    await page.getByRole("menuitem", { name: "Move up", exact: true }).click();
    check(`${width}px reviewer pending EOF repro`, await source() === "Added\n\nExisting.");
    for (const ending of ["", "\n", "\n\n", "\r\n"]) {
      for (const command of ["Move down", "Delete block"]) {
        const eol = ending.startsWith("\r") ? "\r\n" : "\n";
        const prefix = "\ufeffBefore 한국어." + eol.repeat(2);
        const original = prefix + "Existing." + ending;
        await load(original);
        await page.locator(".addblk").click(); await focusedEditor();
        await page.keyboard.type("Alpha"); await page.keyboard.press("Enter"); await page.keyboard.type("Beta");
        await page.locator(command === "Delete block" ? ".blk.edit .kind" : ".blk .kind").nth(command === "Delete block" ? 0 : 1).click();
        await page.getByRole("menuitem", { name: command, exact: true }).click();
        const expected = command === "Delete block" ? original : prefix + "Alpha\n\nBeta" + eol.repeat(2) + "Existing.";
        check(`${width}px ${command} across pending EOF preserves neighbors ${JSON.stringify(ending)}`, await source() === expected);
      }
    }
  }
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const original = "\ufeffFirst Cafe\u0301.\r\n\r\nSecond.\r\n\r\n[[Third|별]]\r\n";
    await load(original);
    await page.getByRole("button", { name: "Add block below", exact: true }).first().click();
    await focusedEditor();
    check(`${width}px gutter insertion is pending until input`, await source() === original);
    await page.keyboard.type("Inserted");
    await page.waitForFunction(() => window.testRaw.includes("Inserted"));
    check(`${width}px gutter inserts at its row without changing neighbors`, await source() === original.replace(".\r\n\r\nSecond", ".\r\n\r\nInserted\r\n\r\nSecond"));
    await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.press("Backspace");
    await page.waitForFunction(raw => window.testRaw === raw, original);
    await page.keyboard.press("Escape");
    check(`${width}px clearing gutter insertion restores exact source`, await source() === original);

    await load("First.\n\nSecond.\n\nThird.");
    await page.locator(".block-handle").first().dragTo(page.locator(".blk").nth(2));
    await page.waitForFunction(() => window.testRaw === "Second.\n\nThird.\n\nFirst.");
    check(`${width}px mouse gutter drag moves across multiple rows`, await source() === "Second.\n\nThird.\n\nFirst.");
    await page.locator(".blk").last().focus();
    await page.keyboard.press("Alt+ArrowUp");
    await page.waitForFunction(() => window.testRaw === "Second.\n\nFirst.\n\nThird.");
    await page.waitForFunction(() => document.querySelectorAll("#blocks > [role=listitem]")[1] === document.activeElement);
    check(`${width}px keyboard move retains row focus`, await page.locator(".blk").nth(1).evaluate(n => n === document.activeElement));

    await load("Seed"); await body.first().click(); await focusedEditor();
    await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("/");
    await page.locator(".block-command-option").first().waitFor({ state: "visible" });
    check(`${width}px slash groups icons and descriptions`, await page.locator(".block-command-heading").count() === 3 && await page.locator(".block-command-option svg").count() === await page.locator(".block-command-option small").count());
    const scrollBeforeMenuMove = await page.locator("#fixture-root").evaluate(n => n.scrollTop);
    await page.keyboard.press("End");
    check(`${width}px End selects final slash item`, await page.locator('[role="option"][aria-selected="true"]').innerText().then(t => t.includes("Table")));
    check(`${width}px slash navigation scrolls only its list`, await page.locator("#fixture-root").evaluate(n => n.scrollTop) === scrollBeforeMenuMove);
    await page.keyboard.press("Home");
    check(`${width}px Home selects first slash item`, await page.locator('[role="option"][aria-selected="true"]').innerText().then(t => t.includes("plain text")));
    await page.keyboard.type("heading");
    await page.waitForFunction(() => document.querySelectorAll(".block-command-option").length === 6);
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
    await editor.locator("h2").waitFor();
    await page.keyboard.type("A section");
    check(`${width}px filtered slash keyboard command inserts heading`, await editor.locator("h2").innerText() === "A section");

    await load("Seed"); await body.first().click(); await focusedEditor();
    await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("/");
    await page.locator(".block-command-option").first().waitFor({ state: "visible" });
    await page.waitForFunction(() => window.testRaw === "/");
    const imeIndex = await page.locator('[role="option"][aria-selected="true"]').getAttribute("data-index");
    await editor.evaluate(node => {
      node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "한" }));
      for (const key of ["ArrowDown", "Home", "End", "Enter", "Escape", "Tab"]) node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: true, keyCode: 229 }));
    });
    check(`${width}px IME simulation bypasses slash navigation and commit keys`, await source() === "/" && await page.locator('[role="option"][aria-selected="true"]').getAttribute("data-index") === imeIndex);
    await editor.evaluate(node => node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한" })));
    await page.keyboard.press("Escape");
    check(`${width}px literal slash survives menu dismissal`, await editor.count() === 1 && await source() === "/");

    for (const [label, selector, expected] of [["Bold", "strong", "**Passage**"], ["Italic", "em", "*Passage*"], ["Inline code", "code", "`Passage`"], ["Strikethrough", "del", "~~Passage~~"]]) {
      await load("Passage tail"); await body.first().click(); await focusedEditor();
      await editor.locator("p").click({ position: { x: 1, y: 10 } });
      await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
      await page.waitForFunction(() => getSelection()?.isCollapsed && getSelection()?.anchorOffset === 0);
      for (let i=0; i<7; i++) await page.keyboard.press("Shift+ArrowRight");
      await page.waitForFunction(() => getSelection()?.toString() === "Passage");
      // Let the browser selectionchange transaction settle before moving focus
      // to a toolbar button, as opposed to only observing its native DOM range.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const tool = page.locator(`.milkdown-toolbar button[aria-label="${label}"]`);
      await tool.waitFor({ state: "visible" });
      if (label === "Italic") { await tool.focus(); await page.keyboard.press("Space"); }
      else await tool.click();
      await editor.locator(selector).waitFor();
      await page.waitForFunction(() => window.testRaw !== "Passage tail");
      assert.equal(await source(), expected + " tail");
      check(`${width}px floating ${label} formats the selected passage`, (await source()) === expected + " tail");
    }
    for (const href of ["javascript:alert(1)", "data:text/html,unsafe", "https://example.invalid/path?q=1#note"]) {
      await load("Passage tail"); await body.first().click(); await focusedEditor();
      await editor.locator("p").click({ position: { x: 1, y: 10 } });
      await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
      await page.waitForFunction(() => getSelection()?.isCollapsed && getSelection()?.anchorOffset === 0);
      for (let i=0; i<7; i++) await page.keyboard.press("Shift+ArrowRight");
      await page.waitForFunction(() => getSelection()?.toString() === "Passage");
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.locator('.milkdown-toolbar button[aria-label="Link"]').click();
      const input = page.locator(".link-edit input");
      await input.waitFor({ state: "visible" }); await input.fill(href); await input.press("Enter");
      const safe = href.startsWith("https:");
      if (safe) { await editor.locator("a").waitFor(); await page.waitForFunction(() => window.testRaw.includes("example.invalid")); }
      check(`${width}px link ${safe ? "retains safe target and selection" : "rejects unsafe scheme"}`, safe ? (await source()) === `[Passage](${href}) tail` : await source() === "Passage tail");
      await page.waitForFunction(() => document.activeElement?.matches('.editor'));
      check(`${width}px link edit restores editor focus`, await editor.evaluate(n => n === document.activeElement || n.contains(document.activeElement)));
    }

    for (const raw of ["> [!NOTE]\n> Keep this extension intact.", "<details><summary>Toggle</summary>\nBody\n</details>", ":::warning\nKeep this syntax.\n:::", "```js {title=sample}\nconst x = 1;\n```", "```js\nunfinished"]) {
      await load(raw); await page.locator(".blk").first().press("Enter");
      await page.locator("textarea").waitFor();
      check(`${width}px unsupported extension stays exact in source mode`, await page.locator("textarea").inputValue() === raw && await source() === raw);
      await page.keyboard.press("Escape");
    }

    const code = "```javascript\nconst next = { value: true };\nconsole.log(next);\n```";
    await load(code); await page.locator(".blk").first().press("Enter");
    await page.locator(".cm-content").waitFor();
    await page.waitForFunction(() => !!document.activeElement?.closest(".cm-editor"));
    check(`${width}px entering code focuses the actual code editor`, await page.evaluate(() => !!document.activeElement?.closest(".cm-editor")));
    check(`${width}px code braces stay supported without source mutation`, await source() === code);
    await page.locator(".milkdown-code-block .language-button").click();
    const search = page.locator('.milkdown-code-block input[placeholder="Search language"]');
    await search.fill("python");
    await page.getByRole("option", {name:"Python", exact:true}).click();
    await page.waitForFunction(() => /^```python/i.test(window.testRaw));
    check(`${width}px language picker updates only code fence language`, (await source()).replace(/^```python/i, "```javascript") === code);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy", exact: true }).click();
    check(`${width}px code copy writes exact code contents`, await page.evaluate(() => navigator.clipboard.readText()) === "const next = { value: true };\nconsole.log(next);");
    const codeSource = "\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n```javascript\r\nconst point = 1;\r\n```\r\n\r\n[[Synthetic target|Cafe\u0301]]\r\n";
    await load(codeSource);
    await page.locator('.blk[data-t="code"] pre code').scrollIntoViewIfNeeded();
    const caretPoint = await page.locator('.blk[data-t="code"] pre code').evaluate(node => {
      const range = document.createRange(); range.setStart(node.firstChild, 6); range.collapse(true);
      const rect = range.getBoundingClientRect(); return { x: rect.x + .5, y: rect.y + rect.height / 2 };
    });
    const hitOffset = await page.evaluate(({ x, y }) => {
      const range = document.caretRangeFromPoint(x, y);
      return { offset: range?.startOffset, text: range?.startContainer.textContent, selection: getSelection()?.toString() };
    }, caretPoint);
    assert.equal(hitOffset.offset, 6, JSON.stringify({ caretPoint, hitOffset }));
    await page.mouse.click(caretPoint.x, caretPoint.y);
    await page.locator(".cm-content").waitFor();
    await page.waitForFunction(() => !!document.activeElement?.closest(".cm-editor"));
    await page.keyboard.type("X");
    await page.waitForFunction(() => window.testRaw.includes("X"));
    assert.equal(await source(), codeSource.replace("const point", "const Xpoint"), `${width}px preview click code-local caret/source`);
    check(`${width}px preview click restores code-local caret and exact source neighbors`, true);
    await load("Paragraph above code.\n\n".repeat(8) + code);
    await page.locator('.blk[data-t="code"]').press("Enter");
    await page.locator(".cm-content").waitFor();
    await page.waitForFunction(() => {
      return [".cm-content", ".milkdown-code-block .tools"].every(selector => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect && rect.top >= 0 && rect.bottom <= innerHeight;
      });
    });
    check(`${width}px keyboard code activation scrolls its content and tools into view`, true);
    await load("- [ ] A task"); await page.locator(".blk").first().press("Enter");
    await page.locator(".list-item .label-wrapper").click();
    await page.waitForFunction(() => /\[[xX]\]/.test(window.testRaw));
    check(`${width}px checklist toggles real Markdown state`, /\[[xX]\] A task/.test(await source()));
    await load("| First | Second |\n| --- | --- |\n| Alpha | Beta |");
    await page.locator(".blk").first().press("Enter");
    await editor.locator("td p").first().click();
    await page.keyboard.press("Home"); await page.keyboard.type("Edited ");
    await page.waitForFunction(() => window.testRaw.includes("Edited"));
    check(`${width}px table cells edit actual Markdown`, (await source()).includes("Edited Alpha") && (await source()).includes("Beta"));
    for (const [filter, tag] of [["quote", "blockquote"], ["divider", "hr"]]) {
      await load("Seed"); await body.first().click(); await focusedEditor();
      await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type("/" + filter);
      await page.locator(".block-command-option").first().waitFor({ state: "visible" });
      await page.keyboard.press("Enter"); await editor.locator(tag).waitFor();
      check(`${width}px ${filter} slash creates a supported node`, await editor.locator(tag).count() === 1);
    }
  }
  console.log(`Browser regressions: ${checks} passed, 0 failed`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
