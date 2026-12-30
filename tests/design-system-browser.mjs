/** Design system view and workspace contrast in a real browser.
 * Start an authenticated loopback app or synthetic API fixture with at least one note, then:
 *   GRAPHSTEAD_PLAYWRIGHT_MODULE=/abs/playwright/index.mjs \
 *     node tests/design-system-browser.mjs http://127.0.0.1:PORT NOTE_ID
 * Presentation evidence only: this does not claim real persistence coverage.
 */
import assert from "node:assert/strict";
import { PRESETS } from "../frontend/presentation/design-system/catalog.ts";

const [origin, note] = process.argv.slice(2);
assert.ok(origin && note, "Pass a loopback origin and a synthetic note ID");
assert.equal(new URL(origin).hostname, "127.0.0.1");
const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch(process.env.GRAPHSTEAD_CHROMIUM ? { executablePath: process.env.GRAPHSTEAD_CHROMIUM } : {});
let checks = 0;
const check = (label, value) => { assert.ok(value, label); checks++; };

/** Lowest ratio over every visible, enabled text element, against its painted ancestor. */
function sweepText() {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const pixel = (color) => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; };
  const luminance = (rgb) => rgb.slice(0, 3).map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const rows = [];
  for (const element of document.querySelectorAll("body *")) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || element.closest(":disabled,[aria-disabled=true],[data-disabled],.vh,.skip,svg")) continue;
    const field = element.matches("input:not([type=checkbox],[type=file]),textarea");
    if (!field && ![...element.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (getComputedStyle(element).color === "rgba(0, 0, 0, 0)") continue;
    let background = [0, 0, 0, 0];
    for (let node = element; node && background[3] < 255; node = node.parentElement) background = pixel(getComputedStyle(node).backgroundColor);
    if (background[3] < 255) background = pixel(getComputedStyle(document.body).backgroundColor);
    const [a, b] = [luminance(pixel(getComputedStyle(element).color)), luminance(background)];
    rows.push({ ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), text: (element.textContent || element.placeholder || "").trim().slice(0, 40), name: element.className || element.tagName });
  }
  rows.sort((x, y) => x.ratio - y.ratio);
  return { count: rows.length, lowest: rows[0] };
}
const overflow = () => { const main = document.querySelector("#main .scroll"); return document.documentElement.scrollWidth - innerWidth + (main.scrollWidth - main.clientWidth); };

const report = [];
await Promise.all([[1440, 900], [390, 844]].flatMap(([width, height]) => ["light", "dark"].map(async (theme) => {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, locale: "en-US" });
  await page.addInitScript(() => localStorage.setItem("graphstead-lang", "en"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => { errors.push(`Unexpected dialog: ${dialog.message()}`); dialog.dismiss(); });
  const name = `${width} ${theme}`, mobile = width === 390;
  const sweep = async (label) => {
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const { count, lowest } = await page.evaluate(sweepText);
    report.push({ name, label, count, lowest: Math.floor(lowest.ratio * 100) / 100 });
    check(`${name} ${label} text AA: ${JSON.stringify(lowest)}`, lowest.ratio >= 4.5);
    check(`${name} ${label} has no horizontal overflow`, await page.evaluate(overflow) <= 0);
  };
  const openDesign = async () => {
    if (mobile) await page.click('[data-sidebar-toggle="true"]');
    await page.locator(`${mobile ? ".drawer" : "#side"} .account:visible`).first().click();
    await page.locator('.pop.account-menu [role="menuitem"]').filter({ hasText: "Settings" }).click();
    await page.waitForSelector(".settings-dlg");
    await page.getByRole("tab", { name: "Preferences", exact: true }).click();
    await page.locator('.settings-dlg [data-setting-id="general.designSystem"]').click();
    await page.waitForSelector(".settings-dlg", { state: "hidden" });
    if (mobile) await page.waitForSelector(".drawer", { state: "hidden" });
    await page.waitForSelector(".ds");
  };
  await page.goto(`${origin}/?note=${note}`);
  await page.waitForSelector("#blocks");
  await page.waitForTimeout(400);
  await sweep("workspace");
  check(`${name} no direct footer design action`, await page.locator('.nav footer button:has-text("Design system")').count() === 0);

  // Unsaved title edits must survive a visit to the design view.
  const draft = (await page.inputValue("#note-title")) + " draft";
  await page.fill("#note-title", draft);
  await openDesign();
  check(`${name} design entry is current`, (await page.locator('.crumb-title[aria-current="page"]').textContent())?.trim() === "Design system");
  check(`${name} design heading owns focus`, await page.evaluate(() => document.activeElement?.matches(".ds h1")));
  check(`${name} focus left hidden dialog`, await page.evaluate(() => !document.activeElement?.closest(".settings-dlg")));
  check(`${name} pages are not marked current`, await page.locator('.doc[aria-current="page"]').count() === 0);
  check(`${name} unsaved Save stays reachable`, await page.locator(".save").isVisible());
  await page.getByRole("button", { name: "Back to page" }).click();
  check(`${name} unsaved title survives`, await page.inputValue("#note-title") === draft);
  await openDesign();
  if (mobile) await page.click('[data-sidebar-toggle="true"]');
  await page.locator(`${mobile ? ".drawer" : "#side"} .doc[data-note-id="${note}"] .page-name`).click();
  check(`${name} reselecting the open page keeps edits`, await page.inputValue("#note-title") === draft);
  await openDesign();

  const tab = (label) => page.getByRole("tab", { name: label, exact: true });
  for (const label of ["Themes", "Color", "Type", "Layout", "Components", "Patterns"]) {
    await tab(label).click();
    check(`${name} exactly one section selected`, await page.locator('.ds-tabs [aria-selected="true"]').count() === 1);
    if (label === "Color") {
      check(`${name} live contrast table passes`, await page.locator('.ds-contrast li').count() > 40 && await page.locator('.ds-contrast [data-pass="false"]').count() === 0);
      check(`${name} live accent hex`, (await page.locator(".ds-swatch-row code").first().textContent()) === (theme === "dark" ? "#ff4d94" : "#c8135b"));
    }
    await sweep(label);
  }
  for (const view of ["Board", "List"]) { await tab(view).click(); await sweep(`collection ${view}`); }
  await tab("Themes").focus();
  await page.keyboard.press("ArrowRight");
  // Radix moves roving focus in a timeout, so wait for the state rather than sampling it.
  await page.waitForSelector('.ds-tabs [aria-selected="true"]:text-is("Color")', { timeout: 5000 });
  check(`${name} arrow keys move between sections`, true);

  await tab("Components").click();
  for (const { id, label } of PRESETS) {
    await tab("Themes").click();
    await page.getByRole("radio", { name: new RegExp(`^\\W*${label}`) }).click();
    check(`${name} ${id} is the only checked preset`, await page.locator('.ds-preset[aria-checked="true"]').count() === 1);
    check(`${name} ${id} attribute`, (await page.evaluate(() => document.documentElement.dataset.themePreset ?? "theorvane")) === id);
    await tab("Components").click();
    await sweep(`${id} components`);
    await tab("Patterns").click();
    await sweep(`${id} patterns`);
  }
  check(`${name} choice persists`, await page.evaluate(() => localStorage.getItem("wiki-theme-preset")) === PRESETS.at(-1).id);
  assert.deepEqual(errors, [], name);
  await page.close({ runBeforeUnload: false });
})));
await browser.close();
const lowest = report.reduce((a, b) => (b.lowest < a.lowest ? b : a));
for (const row of report.filter((row) => !/^(catppuccin|tokyo|nord|github|gruvbox|solarized)/.test(row.label))) console.log(`${row.name.padEnd(11)} ${row.label.padEnd(22)} ${String(row.count).padStart(4)} text elements  lowest ${row.lowest.toFixed(2)}:1`);
console.log(JSON.stringify({ checks, sweeps: report.length, lowest, pass: true }));
