/** Real local app checks through Orca. Pass an authenticated synthetic-fixture page ID.
 * No mock transport, injected product markup, external services or persisted credentials.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const page = process.argv[2];
assert.ok(page, "Pass a local synthetic Orca page ID");
const orca = process.env.ORCA_CLI_COMMAND || "orca";
const report = { head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), checks: [], contrast: [] };
const run = (...args) => {
  const execution = spawnSync(orca, ["browser", ...args, "--page", page, "--json"], { encoding: "utf8", timeout: 45000 });
  const result = JSON.parse(execution.stdout);
  if (result.error?.code === "browser_dialog_opened") return { dialogOpened: true };
  assert.ok(result.ok, JSON.stringify(result.error));
  return result.result;
};
const read = (expression) => JSON.parse(run("eval", "--expression", `JSON.stringify(${expression})`).result);
const click = (selector) => run("click", "--selector", selector);
const key = (value) => run("keypress", "--key", value);
const check = (name, condition) => { assert.ok(condition, name); report.checks.push(name); };
const viewport = (width) => run("viewport", "--width", String(width), "--height", width === 390 ? "844" : "900", "--scale", "1", ...(width === 390 ? ["--mobile"] : []));

// Measure computed styles on real controls, including their actual ancestors.
function contrastState(selector, label, kind = "text") {
  const el = document.querySelector(selector);
  if (!el || !el.getClientRects().length) throw Error(`Missing visible ${selector}`);
  const css = getComputedStyle(el);
  const rgb = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
  const luminance = (color) => rgb(color).map((v) => v / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
  let background = css.backgroundColor;
  for (let n = el.parentElement; (background === "transparent" || background === "rgba(0, 0, 0, 0)") && n; n = n.parentElement) background = getComputedStyle(n).backgroundColor;
  if (kind === "focus" && (css.outlineStyle === "none" || parseFloat(css.outlineWidth) < 2)) throw Error(`Missing actual focus outline: ${selector}`);
  if (kind === "indicator" && css.boxShadow === "none") throw Error(`Missing actual selection indicator: ${selector}`);
  const foreground = kind === "focus" ? css.outlineColor : kind === "boundary" ? css.borderTopColor : kind === "indicator" ? css.boxShadow.match(/rgba?\([^)]+\)/)[0] : css.color;
  const a = luminance(foreground), b = luminance(background);
  const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  const minimum = kind === "text" ? 4.5 : 3;
  return { label, selector, foreground, background, ratio: Math.round(ratio * 100) / 100, minimum, pass: ratio >= minimum };
}
const measure = (selector, label, kind) => {
  const value = read(`(${contrastState.toString()})(${JSON.stringify(selector)},${JSON.stringify(label)},${JSON.stringify(kind || "text")})`);
  report.contrast.push(value); check(`${label} contrast >= ${value.minimum}:1`, value.pass);
};

try {
  run("snapshot", "--interactive");
  if (read('!!document.querySelector(".drawer")')) key("Escape");
  check("only loopback fixture targeted", read('location.hostname === "127.0.0.1"'));
  const target = read('document.querySelector(".doc[aria-current=page]")?.dataset.noteId');
  assert.ok(target, "Open the synthetic overview first");
  const base = read('location.origin');
  run("goto", "--url", `${base}/?note=${target}`);
  run("wait", "--selector", "#blocks");
  click('[aria-label="Editing mode"] button:last-child');
  run("wait", "--selector", ".preview p");
  check("English synthetic demo loaded", read('document.querySelector("#note-title")?.value === "Product: Workspace overview"'));
  viewport(1440);
  run("focus", "--selector", ".sidebar-resize"); key("Home");
  check("keyboard sidebar minimum is 224px", read('document.querySelector(".sidebar-resize").getAttribute("aria-valuenow") === "224"'));
  key("End"); check("keyboard sidebar maximum is 360px", read('document.querySelector("#side").getBoundingClientRect().width === 360'));
  key("ArrowLeft"); check("keyboard resize uses 16px increments", read('document.querySelector("#side").getBoundingClientRect().width === 344'));
  const rect = read('(()=>{const b=document.querySelector(".sidebar-resize").getBoundingClientRect();return {x:b.x+b.width/2,y:200}})()');
  run("mouse", "down", "--x", String(rect.x), "--y", String(rect.y));
  run("mouse", "move", "--x", "260", "--y", "200");
  run("mouse", "up", "--x", "260", "--y", "200");
  check("pointer drag resizes the actual pane", read('document.querySelector("#side").getBoundingClientRect().width === 260'));
  click('[aria-label="Close sidebar"]');
  check("desktop sidebar collapses", read('document.querySelector("#app").dataset.side === "closed"'));
  check("collapsing sidebar restores focus to its reopen control", read('document.activeElement.getAttribute("aria-label") === "Toggle sidebar"'));
  click('[aria-label="Toggle sidebar"]');
  check("desktop sidebar reopens", read('document.querySelector("#app").dataset.side !== "closed"'));
  click('[aria-label="Page menu"]'); click('[role="menuitem"]:first-child');
  check("pin uses existing visible UUID", read('document.querySelectorAll(".pinned-page").length === 1 && document.querySelector(".pinned-page").textContent.includes("Workspace overview")'));
  click('.pinned .nav-section'); check("pinned group collapses", read('document.querySelector(".pinned .nav-section").getAttribute("aria-expanded") === "false"'));
  click('.pinned .nav-section');
  const child = read('document.querySelector(\'.doc[data-parent-id="' + target + '"]\')?.dataset.noteId');
  assert.ok(child, "Seed the real parent/child demo relationship");
  check("parent IDs render an actual nested page level", read('document.querySelector(\'.doc[data-note-id="' + child + '"]\').getAttribute("aria-level") === "3"'));
  run("focus", "--selector", `.doc[data-note-id="${target}"]`); key("ArrowLeft");
  check("parent page collapses its own children", read('!document.querySelector(\'.doc[data-note-id="' + child + '"]\')'));
  key("ArrowRight"); key("ArrowRight");
  check("parent page keyboard expansion enters its child", read('document.activeElement.dataset.noteId === ' + JSON.stringify(child)));
  key("ArrowLeft");
  check("child ArrowLeft focuses its actual parent", read('document.activeElement.dataset.noteId === ' + JSON.stringify(target)));
  run("fill", "--selector", "#side .filter input", "--value", "Delivery roadmap");
  check("filter retains matching child with its visible parent", read('document.querySelectorAll("#side .doc").length === 2 && !!document.querySelector(\'.doc[data-note-id="' + target + '"]\')'));
  run("fill", "--selector", "#side .filter input", "--value", "");
  click(`.doc[data-note-id="${child}"] .page-name`); run("wait", "--text", "Milestone one");
  check("child breadcrumb includes its visible parent page", read('document.querySelector(".crumb .dir").textContent.includes("Product: Workspace overview")'));
  click('.pinned-page'); run("wait", "--text", "A home for connected ideas");
  run("hover", "--selector", `.doc[data-note-id="${child}"] > .r`);
  const disabledPlus = read('(()=>{const b=document.querySelector(\'.doc[data-note-id="' + child + '"] .subpage-action\').getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()');
  run("mouse", "click", "--x", String(disabledPlus.x), "--y", String(disabledPlus.y));
  check("disabled subpage plus cannot navigate or create a page", read('document.querySelector(".doc[aria-current=page]").dataset.noteId === ' + JSON.stringify(target)));
  click('.tree > li:first-child > .r'); check("notebook group collapses", read('document.querySelector(".tree > li").getAttribute("aria-expanded") === "false"'));
  run("focus", "--selector", ".tree > li:first-child"); key("ArrowRight");
  check("keyboard notebook expand remains available", read('document.querySelector(".tree > li").getAttribute("aria-expanded") === "true"'));
  click('.nav .find'); run("wait", "--selector", ".search"); key("Escape");
  check("search dismissal restores trigger focus", read('document.activeElement.matches(".find")'));
  click('[aria-label="Toggle knowledge inspector"]');
  check("inspector opens without navigation", read('document.querySelector("#context").getBoundingClientRect().width > 0'));
  click('#context .full-width'); run("wait", "--selector", ".flow.big");
  click('[aria-label="Page menu"]'); click('[role="menuitem"]:nth-child(2)');
  run("wait", "--selector", "#note-title");
  check("edit title returns from graph view to the document", read('!document.querySelector(".flow.big")'));
  check("edit title from graph focuses the real title field", read('document.activeElement.id === "note-title"'));
  click('[aria-label="Toggle knowledge inspector"]');
  check("unsupported access action is honest and disabled", read('document.querySelector(".access-state").disabled && document.querySelector(".access-state").title.includes("not available")'));
  const before = JSON.parse(run("eval", "--expression", `(async()=>JSON.stringify(await (await fetch('/api/notes/${target}')).json()))()`).result);
  run("fill", "--selector", "#note-title", "--value", before.title + " draft");
  check("title edit marks the current page dirty", read('document.querySelector(".save").dataset.dirty === "true"'));
  const other = read('[...document.querySelectorAll(".doc")].find(n=>n.dataset.noteId !== ' + JSON.stringify(target) + ')?.dataset.noteId');
  const navigation = click(`.doc[data-note-id="${other}"] > .r > span:nth-child(2)`);
  check("dirty navigation requires confirmation", navigation.dialogOpened);
  run("dialog", "dismiss");
  check("cancelling navigation preserves title and selection", read('document.querySelector("#note-title").value.endsWith(" draft") && document.querySelector(".doc[aria-current=page]").dataset.noteId === ' + JSON.stringify(target)));
  run("fill", "--selector", "#note-title", "--value", before.title);
  click('[aria-label="Save page"]'); run("wait", "--selector", ".save:not([data-dirty])");
  const after = JSON.parse(run("eval", "--expression", `(async()=>JSON.stringify(await (await fetch('/api/notes/${target}')).json()))()`).result);
  check("title save preserves canonical Markdown bytes", before.body === after.body && before.title === after.title && after.rev > before.rev);
  for (const width of [1440, 390]) {
    viewport(width);
    const nav = width === 390 ? ".drawer " : "#side ";
    for (const theme of ["light", "dark"]) {
      // Toggle through the actual theme control, inside the drawer on mobile.
      if (width === 390) click('[aria-label="Toggle sidebar"]');
      if (read('document.documentElement.dataset.theme') !== theme) click(nav + '.account-strip button:first-child');
      check(`${width}px ${theme}: real theme switch`, read('document.documentElement.dataset.theme') === theme);
      measure(nav + '.find', `${width}px ${theme} search text`);
      measure(nav + '.filter input', `${width}px ${theme} filter boundary`, "boundary");
      run("hover", "--selector", nav + ".find"); measure(nav + '.find', `${width}px ${theme} search hover`);
      run("focus", "--selector", nav + ".find"); key("Tab"); key("Shift+Tab");
      measure(nav + '.find', `${width}px ${theme} keyboard focus`, "focus");
      measure(nav + '.pinned-page', `${width}px ${theme} pinned text`);
      measure(nav + '.account-strip .account', `${width}px ${theme} account text`);
      measure(nav + '.doc[aria-current=page] > .r', `${width}px ${theme} selected page`);
      measure(nav + '.doc[aria-current=page] > .r', `${width}px ${theme} selected page indicator`, "indicator");
      run("hover", "--selector", nav + '.doc[aria-current=page] > .r');
      measure(nav + '.doc[aria-current=page] > .r', `${width}px ${theme} selected page hover`);
      if (width === 390) {
        check(`${theme} drawer fits 390px`, read('document.querySelector(".drawer").getBoundingClientRect().right <= innerWidth'));
        key("Escape");
        check(`${theme} drawer Escape restores focus`, read('document.activeElement.getAttribute("aria-label") === "Toggle sidebar"'));
      }
      measure('#note-title', `${width}px ${theme} page title`);
      measure('.page-metadata', `${width}px ${theme} metadata`);
      measure('.save', `${width}px ${theme} saved pill`);
      measure('.editor-modes [data-state=on]', `${width}px ${theme} selected mode`);
      measure('.editor-modes [data-state=on]', `${width}px ${theme} mode indicator`, "indicator");
      measure('.preview p', `${width}px ${theme} body text`);
      click('[aria-label="Page menu"]'); key("ArrowDown");
      measure('.pop [data-highlighted]', `${width}px ${theme} page menu keyboard item`);
      measure('.pop [data-highlighted]', `${width}px ${theme} page menu keyboard indicator`, "indicator");
      measure('.pop [data-disabled]', `${width}px ${theme} honest disabled menu item`);
      key("Escape");
      check(`${width}px ${theme}: page menu restores focus`, read('document.activeElement.getAttribute("aria-label") === "Page menu"'));
      check(`${width}px ${theme}: no horizontal overflow`, read('document.documentElement.scrollWidth <= innerWidth'));
      check(`${width}px ${theme}: loaded original brand asset`, read('[...document.querySelectorAll(".brand img")].every(n=>n.complete && n.naturalWidth>0)'));
      if (width === 1440) {
        const measure = read('(()=>{const n=document.querySelector(".page");const s=getComputedStyle(n);return n.getBoundingClientRect().width-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight)})()');
        check(`${theme}: centered canvas has 720–800px content`, measure >= 720 && measure <= 800);
      }
    }
  }
  viewport(1440);
  click('#side .workspace-section button');
  run("wait", "--selector", "#blocks.empty-document [contenteditable=true]");
  check("new page shows the genuine empty editor and prompt", read('document.querySelector("#note-title").value === "" && document.querySelector(".page-prompt").textContent.includes("Start writing")'));
  check("new page focuses its title", read('document.activeElement.id === "note-title"'));
  check("new unsaved page reports Draft rather than Saved", read('document.querySelector(".save").textContent.includes("Draft")'));
  click('.pinned-page'); run("wait", "--selector", "#blocks");
  run("goto", "--url", `${base}/?note=${target}`); run("wait", "--selector", "#blocks");
  check("pins are session-view memory and do not survive reload", read('document.querySelectorAll(".pinned-page").length === 0'));
  click('[aria-label="Editing mode"] button:last-child'); run("wait", "--selector", ".preview p");
  report.pass = true;
} catch (error) {
  report.pass = false; report.failure = error.message; throw error;
} finally {
  mkdirSync("test-results/workspace-shell", { recursive: true });
  writeFileSync("test-results/workspace-shell/browser.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ head: report.head, checks: report.checks.length, contrast: report.contrast.length, pass: report.pass, failure: report.failure }));
}
