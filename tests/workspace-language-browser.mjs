/** Real, authenticated synthetic loopback app; no injected UI or mock transport.
 * Run: node tests/workspace-language-browser.mjs ORCA_PAGE_ID SYNTHETIC_NOTE_ID
 * Fixture title: 연구 日本語; body includes 다국어; manual tag/category are mixed-language.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const [page, noteId] = process.argv.slice(2);
assert.ok(page && noteId, "Pass an authenticated synthetic page and note ID");
const cli = process.env.ORCA_CLI_COMMAND || "orca";
const report = { head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), checks: [], cases: [], screenReaderAudio: "not manually tested" };
const run = (...args) => {
  const value = JSON.parse(execFileSync(cli, ["browser", ...args, "--page", page, "--json"], { encoding: "utf8", timeout: 45000 }));
  assert.ok(value.ok, JSON.stringify(value.error));
  return value.result;
};
const read = (expression) => JSON.parse(run("eval", "--expression", `JSON.stringify(${expression})`).result);
const click = (selector) => run("click", "--selector", selector);
const key = (value) => run("keypress", "--key", value);
const check = (label, value) => { assert.ok(value, label); report.checks.push(label); };
const lang = (selector, expected, label) => check(label, read(`document.querySelector(${JSON.stringify(selector)})?.closest('[lang]')?.getAttribute('lang')`) === expected);
const labelLang = (selector, expected, label) => check(label, read(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});return document.getElementById(n.getAttribute('aria-labelledby'))?.closest('[lang]')?.getAttribute('lang')})()`) === expected);
const apiNote = () => JSON.parse(run("eval", "--expression", `(async()=>JSON.stringify(await (await fetch('/api/notes/${noteId}')).json()))()`).result);
const menu = (label) => {
  lang('.pop', 'en', label + ' portal container');
  check(label + ' portal is outside app language scopes', read('!document.querySelector(".pop").closest("#app")'));
  check(label + ' all visible items are English', read('[...document.querySelectorAll(".pop [role=menuitem], .pop .lab")].every(n=>n.closest("[lang]").getAttribute("lang")==="en")'));
};

try {
  run("snapshot", "--interactive");
  check("target is loopback", read('location.hostname === "127.0.0.1"'));
  const base = read('location.origin'), before = apiNote();
  assert.equal(before.title, "연구 日本語", "Refusing an unidentified fixture");
  assert.ok(before.body.includes("다국어"));
  for (const width of [1440, 390]) {
    run("viewport", "--width", String(width), "--height", width === 390 ? "844" : "900", "--scale", "1", ...(width === 390 ? ["--mobile"] : []));
    for (const theme of ["light", "dark"]) {
      const prefix = `${width}px ${theme}: `, nav = width === 390 ? '.drawer ' : '#side ';
      run("goto", "--url", base + '/'); run("wait", "--selector", "#app");
      if (width === 390) click('.top [aria-label="Toggle sidebar"]');
      if (read('document.documentElement.dataset.theme') !== theme) click(nav + '.account-strip button:first-child');
      lang('html', 'ko', prefix + 'document remains Korean');
      for (const selector of ['.find', '.pin-hint', '.nav-section', '.workspace-section button', '.account-strip', '.filter label']) lang(nav + selector, 'en', prefix + selector + ' English');
      lang(nav + '.filter input', 'en', prefix + 'empty filter placeholder English');
      check(prefix + 'navigation label IDs remain unique', read('(()=>{const ids=[...document.querySelectorAll("[id^=side-], [id^=drawer-]")].map(n=>n.id);return new Set(ids).size===ids.length})()'));
      run('fill', '--selector', nav + '.filter input', '--value', '검색 日本語');
      lang(nav + '.filter input', '', prefix + 'entered filter value has no inferred language');
      labelLang(nav + '.filter input', 'en', prefix + 'filter label stays English');
      run('fill', '--selector', nav + '.filter input', '--value', '');
      click(nav + '[aria-label="Account menu"]'); menu(prefix + 'account menu'); key('Escape');
      check(prefix + 'account menu restores focus', read('document.activeElement.getAttribute("aria-label")==="Account menu"'));
      const row = nav + `.doc[data-note-id="${noteId}"]`;
      lang(row, '', prefix + 'user tree-item name is not English');
      lang(row + ' .page-name', '', prefix + 'user title is not English');
      run('hover', '--selector', row + ' > .r');
      click(row + ' [aria-label="Page actions"]'); menu(prefix + 'row actions'); key('Escape');
      check(prefix + 'row action context references neutral user title', read(`(()=>{const n=document.querySelector(${JSON.stringify(row + ' [aria-label="Page actions"]')});const d=document.getElementById(n.getAttribute('aria-describedby'));return d.textContent==='연구 日本語' && d.getAttribute('lang')==='' && document.activeElement===n})()`));
      click(row + ' .page-name'); run('wait', '--selector', '#note-title'); run('wait', '--selector', '#blocks');
      for (const selector of ['.top', '.editor-modes', '.status', '.page-metadata']) lang(selector, 'en', prefix + selector + ' English');
      lang('#note-title', '', prefix + 'note title value has no inferred language');
      labelLang('#note-title', 'en', prefix + 'title accessible label is English');
      lang('.crumb-title', '', prefix + 'breadcrumb user title is neutral');
      lang('.page-metadata .tag', '', prefix + 'manual tag is neutral');
      lang('.tools', 'ko', prefix + 'Korean formatting toolbar retained');
      check(prefix + 'Korean block UI is not under English scope', read('document.querySelector("#blocks").closest("[lang]").getAttribute("lang")==="ko"'));
      click('[aria-label="Page menu"]'); menu(prefix + 'page menu'); key('Escape');
      check(prefix + 'page menu restores focus', read('document.activeElement.getAttribute("aria-label")==="Page menu"'));
      click('[aria-label="Editing mode"] button:last-child'); run('wait', '--selector', '.preview p');
      lang('.preview', '', prefix + 'arbitrary rendered Markdown is neutral');
      click('[aria-label="Editing mode"] button:nth-child(2)'); run('wait', '--selector', '.source-live textarea');
      lang('.source-live textarea', '', prefix + 'raw Markdown value is neutral');
      labelLang('.source-live textarea', 'ko', prefix + 'source label remains Korean');
      check(prefix + 'source value preserves mixed text/BOM/line-end display', read('document.querySelector(".source-live textarea").value') === before.body.replace(/\r\n?/g, '\n'));
      click('[aria-label="Editing mode"] button:first-child'); run('wait', '--selector', '#blocks');
      click('[aria-label="Toggle knowledge inspector"]');
      const inspector = width === 390 ? '.sheet' : '#context';
      run('wait', '--selector', inspector + ' .tabs');
      lang(inspector + ' .tabs', 'ko', prefix + 'Korean inspector retained');
      if (width === 390) key('Escape'); else click('[aria-label="Toggle knowledge inspector"]');
      if (width === 390) click('.top [aria-label="Toggle sidebar"]');
      click(nav + '.account-strip button:nth-child(2)'); run('wait', '--selector', '.dlg');
      lang('.dlg', 'ko', prefix + 'Korean settings dialog retained');
      lang('.dlg [role=switch]', 'ko', prefix + 'Korean settings labels retained');
      lang('.dlg [aria-label="Close"]', 'en', prefix + 'English close control scoped');
      key('Escape');
      if (width === 390) key('Escape');
      click(width === 390 ? '.top [aria-label="Search"]' : '#side .find'); run('wait', '--selector', '.search');
      lang('.search [id][class=vh]', 'en', prefix + 'English search dialog title scoped');
      lang('.search .opts', 'ko', prefix + 'Korean search choices retained');
      labelLang('.search .q input', 'en', prefix + 'English search label scoped');
      lang('.search .q input', 'ko', prefix + 'empty Korean search placeholder retained');
      run('fill', '--selector', '.search .q input', '--value', '日本語 검색');
      lang('.search .q input', '', prefix + 'entered search query neutral');
      run('fill', '--selector', '.search .q input', '--value', ''); key('Escape');
      click('[aria-label="Page menu"]'); click('.pop [role=menuitem]:first-child');
      if (width === 390) click('.top [aria-label="Toggle sidebar"]');
      lang(nav + '.pinned-page', '', prefix + 'pinned user title is not English');
      if (width === 390) key('Escape');
      if (width === 390) click('.top [aria-label="Toggle sidebar"]');
      click(nav + '.workspace-section button'); run('wait', '--selector', '#note-title');
      lang('#note-title', 'en', prefix + 'empty Untitled placeholder English');
      lang('.page-prompt', 'en', prefix + 'English empty editor prompt scoped');
      // The existing drawer close handler restores its navigation trigger;
      // desktop creation focuses the title directly. Language metadata must
      // preserve both contracts rather than introduce a focus behavior change.
      check(prefix + 'new-page focus contract preserved', read(width === 390
        ? 'document.activeElement.getAttribute("aria-label")==="Toggle sidebar"'
        : 'document.activeElement.id==="note-title"'));
      report.cases.push({ width, height: width === 390 ? 844 : 900, theme, pass: true });
    }
  }
  const after = apiNote();
  check('language UI checks do not change note bytes/title/revision', after.body === before.body && after.title === before.title && after.rev === before.rev);
  report.pass = true;
} catch (error) { report.pass = false; report.failure = error.message; throw error; }
finally {
  mkdirSync('test-results/workspace-language', { recursive: true });
  writeFileSync('test-results/workspace-language/browser.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ head: report.head, checks: report.checks.length, cases: report.cases, pass: report.pass, failure: report.failure }));
}
