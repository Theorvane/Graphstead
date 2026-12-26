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
      import "../app/static/integration.css";
      function App() {
        const [raw, setRaw] = useState(""), [key, setKey] = useState(0);
        window.testRaw = raw;
        window.testKey = key;
        window.loadNote = value => { setRaw(value); setKey(key + 1); return key + 1; };
        const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
        const api = async (_, options) => ({ html: options.body.blocks.map(value => "<p>" + escape(value) + "</p>") });
        return <Blocks key={key} raw={raw} setRaw={setRaw} api={api} documentKey={String(key)} />;
      }
      createRoot(document.getElementById("app")).render(<App />);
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
    response.end('<link rel="stylesheet" href="/editor.css"><div id="app"></div><script src="/editor.js"></script>');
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
  await page.getByRole("button", { name: "본문 블록 메뉴" }).first().click();
  await page.getByRole("menuitem", { name: "블록 삭제" }).click();
  check("menu delete does not activate a stale slice", await editor.count() === 0 && !(await source()).includes("First"));
  await load("First paragraph.\n\nSecond paragraph.");
  await page.getByRole("button", { name: "본문 블록 메뉴" }).first().click();
  await page.getByRole("menuitem", { name: "아래로 이동" }).click();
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
      document.caretRangeFromPoint = undefined;
      document.caretPositionFromPoint = fallback ? (x, y) => {
        const range = window.savedRangeFromPoint(x, y);
        return range && { offsetNode: range.startContainer, offset: range.startOffset };
      } : undefined;
    }, fallback);
    await body.first().click(); await focusedEditor();
    check(`caret activation works with ${fallback ? "position fallback" : "no point API"}`, await editor.count() === 1);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const lossless of [false, true]) {
      const before = lossless ? "\ufeffBefore Cafe\u0301 한국어." : "Before.";
      const after = lossless ? "[[Synthetic target|별]]\r\n" : "After.";
      const gap = lossless ? "\r\n\r\n" : "\n\n";
      const active = "Alpha\n\nBeta";
      for (const [command, expected] of [
        ["블록 삭제", before + gap + gap + after],
        ["위로 이동", (lossless ? "\ufeff" : "") + active + gap + before.replace(/^\ufeff/, "") + gap + after],
        ["아래로 이동", before + gap + after.replace(/\r\n$/, "") + gap + active + (lossless ? "\r\n" : "")],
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
    check(`${width}px active last row cannot move into its internal paragraph`, await page.getByRole("menuitem", { name: "아래로 이동", exact: true }).getAttribute("aria-disabled") === "true");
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
        await page.getByRole("menuitem", { name: "위로 이동", exact: true }).click();
        const moved = prefix + added + gap + "Existing.";
        check(`${width}px pending insertion moves up with a separate seam ${JSON.stringify(ending)} ${added}`, await source() === moved);
        // Once the session closes, each parsed paragraph is an ordinary row.
        // Move Existing up, then down, across the EOF seam without losing bytes.
        await page.locator(".blk .kind").last().click();
        await page.getByRole("menuitem", { name: "위로 이동", exact: true }).click();
        await page.locator(".blk .kind").nth(added.includes("Beta") ? 2 : 1).click();
        await page.getByRole("menuitem", { name: "아래로 이동", exact: true }).click();
        check(`${width}px EOF seam roundtrip preserves bytes ${JSON.stringify(ending)} ${added}`, await source() === moved);
      }
    }
    await load("Existing.");
    await page.locator(".addblk").click(); await focusedEditor(); await page.keyboard.type("Added");
    await page.locator(".blk.edit .kind").click();
    await page.getByRole("menuitem", { name: "위로 이동", exact: true }).click();
    check(`${width}px reviewer pending EOF repro`, await source() === "Added\n\nExisting.");
    for (const ending of ["", "\n", "\n\n", "\r\n"]) {
      for (const command of ["아래로 이동", "블록 삭제"]) {
        const eol = ending.startsWith("\r") ? "\r\n" : "\n";
        const prefix = "\ufeffBefore 한국어." + eol.repeat(2);
        const original = prefix + "Existing." + ending;
        await load(original);
        await page.locator(".addblk").click(); await focusedEditor();
        await page.keyboard.type("Alpha"); await page.keyboard.press("Enter"); await page.keyboard.type("Beta");
        await page.locator(command === "블록 삭제" ? ".blk.edit .kind" : ".blk .kind").nth(command === "블록 삭제" ? 0 : 1).click();
        await page.getByRole("menuitem", { name: command, exact: true }).click();
        const expected = command === "블록 삭제" ? original : prefix + "Alpha\n\nBeta" + eol.repeat(2) + "Existing.";
        check(`${width}px ${command} across pending EOF preserves neighbors ${JSON.stringify(ending)}`, await source() === expected);
      }
    }
  }
  console.log(`Browser regressions: ${checks} passed, 0 failed`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
