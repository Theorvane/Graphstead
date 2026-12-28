/** Authenticated browser acceptance against a disposable local acceptance receipt.
 * Set GRAPHSTEAD_BROWSER_CLI to the browser automation CLI (tab, eval, click commands).
 * Run: GRAPHSTEAD_ACCEPTANCE_RECEIPT=/protected/temp/receipt.json node tests/editor-browser.mjs
 * Only loopback TLS fixtures are accepted. No production fixtures or OS IME are used.
 */
import assert from "node:assert/strict";
import { spawnSync, fork } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import https from "node:https";
import { once } from "node:events";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const receipt = JSON.parse(readFileSync(process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT, "utf8"));
const origin = new URL(receipt.origin);
assert.equal(origin.hostname, "127.0.0.1", "Refusing non-local acceptance target");
assert.match(receipt.project, /^graphstead-acceptance-/);
const access = JSON.parse(readFileSync(join(receipt.root, "secrets/owner-access.json"), "utf8"));
const ca = readFileSync(join(receipt.root, "secrets/tls/ca.crt"));
const browserCli = process.env.GRAPHSTEAD_BROWSER_CLI;
assert.ok(browserCli, "Set GRAPHSTEAD_BROWSER_CLI to the browser automation executable");
// Separate server process keeps the event loop available during synchronous CLI calls.
const proxyProcess = fork(new URL('./editor-proxy.mjs', import.meta.url), [process.env.GRAPHSTEAD_ACCEPTANCE_RECEIPT], {stdio: ['ignore','ignore','pipe','ipc']});
const [proxyReady] = await once(proxyProcess, 'message');
const proxy = proxyReady.url;
const report = { checks: [], ime: "composition-event/keyCode simulation; no real OS IME", failures: [] };
if(process.env.GRAPHSTEAD_EDITOR_NEGATIVE)assert.ok(receipt.project.startsWith('graphstead-acceptance-isolated-controller-'),'Negative controls are source-only');
const created = [];
let page, profile, cookie = "", csrf = "", workspaceIdentity;
function command(args, input) {
  const result = spawnSync(browserCli, [...args, "--json"], { input, encoding: "utf8", timeout: 45000 });
  const value = JSON.parse(result.stdout);
  assert.ok(result.status === 0 && value.ok, `${args[0]}: ${value.error?.message || result.stderr}`);
  return value.result;
}
const act = (...args) => command([args[0], "--page", page, ...args.slice(1)]);
const evaluate = (expression) => act("eval", "--expression", expression).result;
const read = (expression) => JSON.parse(evaluate(`JSON.stringify(${expression})`));
const key = (value) => act("keypress", "--key", value === "Meta+A" && process.platform !== "darwin" ? "Control+A" : value);
const click = (selector) => act("click", "--selector", selector);
const type = (value) => act("type", "--input", value);
const wait = (selector) => act("wait", "--selector", selector);
function uiState() {
  return read(`(()=>{const visible=n=>{const r=n.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(n).visibility!=='hidden'};return {locale:document.documentElement.lang,theme:document.documentElement.dataset.theme,viewport:{width:innerWidth,height:innerHeight},blockPreviewPlaceholders:[...document.querySelectorAll('.blk [data-block-body]')].filter(n=>n.innerHTML.trim()==='<p>…</p>').length,drawerVisible:[...document.querySelectorAll('.drawer')].filter(visible).length,brandImages:[...document.querySelectorAll('.brand img')].map(n=>({source:new URL(n.src).pathname,complete:n.complete,naturalWidth:n.naturalWidth,visible:visible(n)})),workspaceTriggers:[...document.querySelectorAll('.drawer .ws-trigger')].map(n=>({visible:visible(n),accessibleLabel:n.getAttribute('aria-label'),hasAvatar:!!n.querySelector('.ws-avatar'),hasWorkspaceName:!!n.querySelector('.ws-trigger-name')?.textContent.trim()})),brandResources:performance.getEntriesByType('resource').filter(n=>['/static/brand-mark-light.svg','/static/brand-mark-dark.svg','/static/favicon.svg'].includes(new URL(n.name).pathname)).map(n=>({path:new URL(n.name).pathname,responseStatus:n.responseStatus,decodedBytes:n.decodedBodySize}))}})()`);
}
const check = (name, condition) => {assert.ok(condition,name);report.checks.push(name);console.log(name);};
function untilUi(expression) {
  evaluate(`(async()=>{const deadline=performance.now()+10000;while(!(${expression})){if(performance.now()>deadline)throw Error('Bounded UI readiness deadline');await new Promise(requestAnimationFrame)}await new Promise(requestAnimationFrame)})()`);
}
function workspaceChrome(scope) {
  return `(()=>{const nodes=[...document.querySelectorAll(${JSON.stringify(scope+" .ws-trigger")})].filter(n=>n.getBoundingClientRect().width>0);if(nodes.length!==1)return false;const n=nodes[0];return n.getAttribute('aria-label')===(document.documentElement.lang==='ko'?'워크스페이스 전환':'Switch workspace')&&n.querySelector('.ws-trigger-name')?.textContent===${JSON.stringify(workspaceIdentity.name)}&&n.querySelector('.ws-avatar')?.textContent===${JSON.stringify([...workspaceIdentity.name.trim()][0].toUpperCase())}})()`;
}
function isAuthorizedReadRetry(text) {
  try { return JSON.parse(text)?.detail === "Access changed; retry request"; }
  catch { return false; }
}
async function api(method, path, body, attempt=0) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = https.request(new URL("/api" + path, origin), {
      method, ca, headers: { Origin: origin.origin, Cookie: cookie, "X-CSRF": csrf,
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) },
    }, (response) => {
      let text = ""; response.on("data", (chunk) => text += chunk);
      response.on("end", () => {
        if (response.headers["set-cookie"]) cookie = response.headers["set-cookie"][0].split(";", 1)[0];
        if (response.statusCode===409 && method==="GET" && attempt<3 && isAuthorizedReadRetry(text)) {
          (report.readRetries ??= []).push({path:path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,":synthetic-id"),attempt:attempt+1});
          setTimeout(()=>api(method,path,body,attempt+1).then(resolve,reject),100);return;
        }
        if (response.statusCode >= 400) {
          let detail;try{detail=JSON.parse(text).detail}catch{detail="non-JSON response"}
          (report.apiFailures ??= []).push({method,path:path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,":synthetic-id"),status:response.statusCode,detail:typeof detail==="string"?detail.slice(0,160):"structured detail"});
          return reject(new Error(`Synthetic API ${method} ${path}: ${response.statusCode}`));
        }
        resolve(JSON.parse(text));
      });
    });
    request.on("error", reject); request.end(data);
  });
}
async function open(body, name = "Editor check") {
  const note = await api("POST", "/notes", { title: `${name} ${Date.now()} ${created.length}`, body });
  created.push(note.id);
  act("goto", "--url", `${proxy}/?note=${note.id}`);
  wait("#blocks");
  if (body.replace(/^\ufeff/, "").trim()) wait(".blk [data-block-body] p, .blk [data-block-body] pre, .blk [data-block-body] h1");
  else wait('[contenteditable="true"]');
  return note.id;
}
async function save(id) {
  const before = await api("GET", "/notes/" + id);
  click('button[aria-label="Save page"]');
  for (let i = 0; i < 60; i++) {
    const note = await api("GET", "/notes/" + id);
    if (note.rev > before.rev) { act("wait", "--text", "Saved"); return note; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Synthetic save did not advance its revision");
}
function activate() {
  click(".blk [data-block-body]"); wait('[contenteditable="true"]');
  act("focus", "--selector", '[contenteditable="true"]'); key("Meta+A");
}
function editorText() { return read('document.querySelector(\'[contenteditable="true"]\')?.textContent'); }
function visibleMenu() { return read('[...document.querySelectorAll(".milkdown-slash-menu")].some(n=>n.getClientRects().length && getComputedStyle(n).visibility!=="hidden" && getComputedStyle(n).display!=="none")'); }

try {
  csrf = (await api("POST", "/login", { username: access.username, password: access.password })).csrf;
  report.sourceRevision = (await api("GET", "/status")).revision;
  profile = command(["tab", "profile", "create", "--label", "Editor issue acceptance", "--scope", "isolated"]).profile.id;
  page = command(["tab", "create", "--url", proxy, "--profile", profile]).browserPageId;
  act("snapshot", "--interactive");
  if (process.env.GRAPHSTEAD_RECONCILIATION) {
    report.loginBrandState = uiState();
    check("login includes both exact theme brand assets", read('[...document.querySelectorAll(".login-pane .brand img")].map(n=>n.getAttribute("src")).join(",")') === "/static/brand-mark-light.svg,/static/brand-mark-dark.svg");
    check("favicon points to the Diagonal Grid asset", read('document.querySelector(\'link[rel="icon"][type="image/svg+xml"]\')?.getAttribute("href")') === "/static/favicon.svg");
    for (const theme of ["light", "dark"]) {
      evaluate(`localStorage.setItem('wiki-theme',${JSON.stringify(theme)});location.reload()`);wait('input[name="password"]');
      untilUi('[...document.querySelectorAll(".login-pane .brand img")].length===2&&[...document.querySelectorAll(".login-pane .brand img")].every(n=>n.complete&&n.naturalWidth>0)');
      check(`login ${theme} selects exactly its loaded Graphstead brand`,read(`(()=>{const marks=[...document.querySelectorAll('.login-pane .brand img')],visible=marks.filter(n=>n.getBoundingClientRect().width>0);return document.documentElement.dataset.theme===${JSON.stringify(theme)}&&marks.length===2&&visible.length===1&&visible[0].getAttribute('src')==='/static/brand-mark-${theme}.svg'&&document.querySelector('.login-pane .brand').textContent.trim()==='Graphstead'})()`));
    }
  }
  assert.ok(typeof access.username === "string" && access.username.length > 0, "Fixture must supply the genuine owner username");
  command(["fill", "--page", page, "--selector", 'input[name="username"]', "--value-stdin"], access.username);
  command(["fill", "--page", page, "--selector", 'input[name="password"]', "--value-stdin"], access.password);
  click('button[type="submit"]'); wait("#app");
  const session=await api("GET","/session"),workspaces=await api("GET","/workspaces");
  const matchingWorkspaces=workspaces.filter(w=>w.id===session.workspace_id);
  assert.equal(matchingWorkspaces.length,1,"Authenticated workspace identity must be unambiguous");
  workspaceIdentity=matchingWorkspaces[0];assert.ok(workspaceIdentity.name.trim());
  act("viewport", "--width", "1440", "--height", "900", "--scale", "1");

  for (const width of [1440, 390]) {
    act("viewport", "--width", String(width), "--height", "900", "--scale", "1", ...(width === 390 ? ["--mobile"] : []));
    if (process.env.GRAPHSTEAD_RECONCILIATION) {
      await open("Brand theme acceptance.", "Brand acceptance");
      for (let i = 0; i < 2; i++) {
        if(width === 390) click('button[aria-label="Toggle sidebar"]');
        const expectedTheme=read('document.documentElement.dataset.theme')==="dark"?"light":"dark";
        click(width === 390 ? '.drawer .account-strip button:first-child' : '#side .account-strip button:first-child');
        untilUi(workspaceChrome(width===390?'.drawer':'#side'));
        check(`${width}px theme preserves accessible authorized workspace identity`,read('document.documentElement.dataset.theme')===expectedTheme&&read(workspaceChrome(width===390?'.drawer':'#side')));
        if(width === 390) click('.drawer button[aria-label="Close sidebar"]');
      }
      if (width === 390) {
        click('button[aria-label="Toggle sidebar"]');
        report.mobileDrawerBrandState = uiState();
        untilUi(workspaceChrome('.drawer'));
        check("390px drawer exposes exact authorized workspace identity",read(workspaceChrome('.drawer')));
        key("Escape");
      }
      const target = await open("# Stable target\n\nNavigation marker.", "Stable target");
      await open(`[[id:${target}#stable-target|Open stable target]]`, "Stable source");
      click('[aria-label="Editing mode"] button:nth-child(4)');
      wait(`a[href*="note=${target}"]`); click(`a[href*="note=${target}"]`);
      wait("#stable-target");
      check(`${width}px branded workspace follows stable note ID and anchor`, read('document.querySelector(\'#note-title\')?.value.startsWith("Stable target")') && read('document.querySelector("#stable-target")?.textContent') === "Stable target");
      click('[aria-label="Editing mode"] button:first-child'); wait("#blocks");
    }
    const before = "\ufeffBefore Cafe\u0301 한국어.";
    const after = "[[Synthetic target|별]]\r\n";
    const gap = "\r\n\r\n";
    const active = "Alpha\n\nBeta";
    for (const [label, expected] of [
      ["블록 삭제", before + gap + gap + after],
      ["위로 이동", "\ufeff" + active + gap + before.slice(1) + gap + after],
      ["아래로 이동", before + gap + after.slice(0, -2) + gap + active + "\r\n"],
    ]) {
      const id = await open(before + gap + "Original." + gap + after, "Multiparagraph row");
      click('.blk[data-t="p"]:nth-child(2) [data-block-body]'); wait('[contenteditable="true"]');
      act("focus", "--selector", '[contenteditable="true"]'); key("Meta+A");
      type("Alpha"); key("Enter"); type("Beta");
      check(`${width}px Enter creates two paragraphs in one active row`, read('document.querySelectorAll(".blk.edit [contenteditable=true] p").length') === 2);
      click('.blk.edit .kind');
      click(`[role="menuitem"]${label === "블록 삭제" ? ".del" : ""}:nth-child(${label === "블록 삭제" ? 4 : label === "위로 이동" ? 2 : 3})`);
      check(`${width}px ${label} exits active session`, read('document.querySelectorAll(".blk.edit").length') === 0);
      check(`${width}px ${label} saves whole row and exact neighbors`, (await save(id)).body === expected);
      act("reload"); wait("#blocks");
      click('[aria-label="Editing mode"] button:nth-child(2)'); wait('.source-live textarea');
      // HTML textarea.value normalizes CRLF; the API remains the byte authority.
      check(`${width}px ${label} reload/source bytes are lossless`, (await api("GET", "/notes/" + id)).body === expected && read('document.querySelector(\'.source-live textarea\').value') === expected.replaceAll("\r\n", "\n"));
      click('[aria-label="Editing mode"] button:first-child'); wait("#blocks");
    }
    for (const [original, added, neighborDown, expected] of [
      ["Existing.", "Added", false, "Added\n\nExisting."],
      ["\ufeffBefore 한국어.\r\n\r\nExisting.\r\n", "Alpha\n\nBeta", true, "\ufeffBefore 한국어.\r\n\r\nAlpha\n\nBeta\r\n\r\nExisting."],
      ["Before.\n\nExisting.\n\n", "Added", false, "Before.\n\nAdded\n\nExisting."],
    ]) {
      const id = await open(original, "Pending insertion seam");
      click(".addblk"); wait('[contenteditable="true"]');
      act("focus", "--selector", '[contenteditable="true"]');
      for (const [index, paragraph] of added.split("\n\n").entries()) {
        if (index) key("Enter");
        type(paragraph);
      }
      click(neighborDown ? ".blk:nth-child(2) .kind" : ".blk.edit .kind");
      click(`[role="menuitem"]:nth-child(${neighborDown ? 3 : 2})`);
      check(`${width}px pending EOF seam save ${JSON.stringify(original)}`, (await save(id)).body === expected);
      act("reload"); wait("#blocks");
      click('[aria-label="Editing mode"] button:nth-child(2)'); wait('.source-live textarea');
      check(`${width}px pending EOF seam reload/source`, (await api("GET", "/notes/" + id)).body === expected && read('document.querySelector(\'.source-live textarea\').value') === expected.replaceAll("\r\n", "\n"));
      click('[aria-label="Editing mode"] button:first-child'); wait("#blocks");
    }
    check(`${width}px document has no horizontal overflow`, read("document.documentElement.scrollWidth<=innerWidth"));
  }
  if (!process.env.GRAPHSTEAD_MULTIPARAGRAPH_ONLY) {
  act("viewport", "--width", "1440", "--height", "900", "--scale", "1");
  let id = await open("");
  click('[contenteditable="true"]'); type("Continuous typing 한국어");
  check("empty direct body retains continuous typing", editorText() === "Continuous typing 한국어");
  check("empty direct save bytes", (await save(id)).body === "Continuous typing 한국어");
  act("reload"); wait(".blk [data-block-body] p");
  // Row previews are asynchronous; a <p>…</p> placeholder is not rendered content.
  untilUi("[...document.querySelectorAll('.blk [data-block-body]')].some(n=>n.innerHTML.trim()!=='<p>…</p>')");
  check("empty edit persisted after reload", read('document.querySelector("#blocks").textContent.includes("Continuous typing 한국어")'));

  id = await open("\ufeff  \r\n\r\n"); click('[contenteditable="true"]'); type("Blank");
  check("blank BOM and whitespace bytes survive direct insertion", (await save(id)).body === "\ufeffBlank  \r\n\r\n");

  id = await open("Alpha beta gamma.");
  const point = read('(()=>{const n=document.querySelector("[data-block-body] p").firstChild;const r=document.createRange();r.setStart(n,6);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x+0.5,y:b.y+b.height/2}})()');
  act("mouse", "click", "--x", String(point.x), "--y", String(point.y)); wait('[contenteditable="true"]');
  type("X");
  check("existing single click preserves caret position", (await save(id)).body === "Alpha Xbeta gamma.");

  id = await open("Seed"); activate(); key("Backspace");
  check("clearing the active paragraph keeps an editor", read('document.querySelectorAll(\'[contenteditable="true"]\').length') === 1);
  type("After clear"); check("typing after deletion survives", (await save(id)).body === "After clear");
  click(".addblk"); wait('[contenteditable="true"]');
  act("focus", "--selector", ".blk.edit"); key("Alt+ArrowDown"); key("Enter");
  type("All added characters");
  check("plus insertion does not truncate first input", (await save(id)).body === "After clear\n\nAll added characters");

  for (const [prefix, selector, label] of [
    ["# ", "h1", "heading"], ["- ", "ul", "bullet list"], ["1. ", "ol", "ordered list"],
    ["- [ ] ", '.label.unchecked', "task list"], ["> ", "blockquote", "quote"], ["``` ", ".cm-content", "code"],
  ]) {
    id = await open("Seed"); activate(); type(prefix); type("Content");
    check("native input rule: " + label, read(`!!document.querySelector('[contenteditable="true"] ${selector.replaceAll('"', '\\"')}')`));
    const saved = await save(id);
    if (label === "task list") check("native task serializes checkbox Markdown", /^[-*+] \[ \] Content/.test(saved.body));
  }

  id = await open("Seed"); activate(); type("/heading"); wait(".milkdown-slash-menu");
  check("slash filter uses native choices", visibleMenu() && read('document.querySelector(".milkdown-slash-menu").textContent.includes("Heading 2") && !document.querySelector(".milkdown-slash-menu").textContent.includes("Bullet List")'));
  key("ArrowDown"); key("Enter"); type("Chosen");
  check("slash ArrowDown and Enter insert heading 2", read('document.querySelector(\'[contenteditable="true"] h2\')?.textContent') === "Chosen");
  await save(id);

  id = await open("Seed"); activate(); type("/heading"); key("ArrowDown"); key("ArrowUp"); key("Enter"); type("Chosen");
  check("slash ArrowUp returns to heading 1", read('document.querySelector(\'[contenteditable="true"] h1\')?.textContent') === "Chosen");
  await save(id);

  id = await open("Seed"); activate(); type("/heading"); key("Escape");
  check("slash Escape keeps editor and literal text", read('document.activeElement?.getAttribute("contenteditable")') === "true" && editorText() === "/heading" && !visibleMenu());
  type(" literal"); check("slash cancellation preserves continued typing", (await save(id)).body === "/heading literal");

  for (const text of ["A / literal slash", "https://example.invalid/a/b"]) {
    id = await open("Seed"); activate(); type(text);
    const noMenu = !visibleMenu() && editorText() === text;
    const saved = await save(id), preview = await api("POST", "/preview", {body: saved.body});
    check("literal prose/URL slash stays literal: " + text, noMenu && preview.html.includes(text));
  }
  id = await open("```text\nSeed\n```"); activate(); type("/literal/path");
  check("slash in code does not open insertion", !visibleMenu());
  check("code slash remains source data", (await save(id)).body.includes("/literal/path"));

  id = await open("Seed"); activate(); type("/heading");
  const ime = read('(()=>{const e=document.querySelector(\'[contenteditable="true"]\');const before=e.innerHTML;e.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"한"}));for(const key of ["Enter","Escape","ArrowDown"])e.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key,isComposing:true,keyCode:229}));const same=e.innerHTML===before;e.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true,data:"한글"}));e.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:"Enter",isComposing:false,keyCode:229}));return {same,editor:document.contains(e),stillText:e.textContent}})()');
  check("simulated Korean composition keys do not execute slash commands", ime.same && ime.editor && ime.stillText === "/heading");
  type("한글"); check("Korean text survives after composition simulation", (await save(id)).body === "/heading한글");

  const prefix = "\ufeff---\r\nlabel: Cafe\u0301\r\n---\r\n\r\n# Seed\r\n\r\n";
  const suffix = "\r\n\r\n[[Synthetic target|별]]\r\n";
  id = await open(prefix + "Existing paragraph." + suffix);
  click('.blk[data-t="p"] [data-block-body]'); wait('[contenteditable="true"]');
  act("focus", "--selector", '[contenteditable="true"]'); key("Meta+A"); type("Edited 한국어");
  check("frontmatter/wiki/Unicode/CRLF neighbors remain exact", (await save(id)).body === prefix + "Edited 한국어" + suffix);
  click('[aria-label="Editing mode"] button:nth-child(2)'); wait('.source-live textarea');
  check("source mode preserves wiki/frontmatter data", read('document.querySelector(".source-live textarea").value').includes("[[Synthetic target|별]]"));
  click('[aria-label="Editing mode"] button:first-child'); wait("#blocks");
  check("wiki links retain source fallback", read('document.querySelector("#blocks").textContent.includes("[[Synthetic target|별]]")'));

  act("viewport", "--width", "390", "--height", "844", "--scale", "1", "--mobile");
  id = await open("Seed"); activate(); type("/heading");
  check("narrow mobile slash menu stays inside viewport", read('(()=>{const n=document.querySelector(".milkdown-slash-menu");const b=n.getBoundingClientRect();return b.left>=0 && b.right<=innerWidth+1 && document.documentElement.scrollWidth<=innerWidth})()'));
  key("Escape"); key("Meta+A"); type("Mobile 한국어");
  check("narrow mobile direct typing persists", (await save(id)).body === "Mobile 한국어");
  check("narrow mobile has no horizontal overflow", read("document.documentElement.scrollWidth<=innerWidth"));
  }
  if (process.env.GRAPHSTEAD_RECONCILIATION) {
    const visible = await open("Member visible marker.", "Member visible");
    const hidden = await open("Owner-only marker.", "Owner restricted");
    await api("PUT", `/notes/${hidden}/permissions`, { restricted: true, parent_id: null, grants: [] });
    const password = randomBytes(24).toString("base64url");
    const member = await api("POST", "/workspace/users", { username: "Synthetic reconciliation member", password, role: "editor" });
    click('button[aria-label="Toggle sidebar"]'); click('.drawer [aria-label="Account menu"]');
    check("account menu has one localized Sign out action",read('(()=>{const matches=document.querySelectorAll(".pop [role=menuitem].del");return matches.length===1&&matches[0].textContent.trim()===(document.documentElement.lang==="ko"?"로그아웃":"Sign out")})()'));
    click('.pop [role="menuitem"].del');wait('input[name="password"]');
    check("sign out removes the authenticated UI",read('!document.querySelector("#app")&&!!document.querySelector(".login-pane")'));
    const signedOut=JSON.parse(evaluate('(async()=>JSON.stringify({status:(await fetch("/api/session")).status}))()'));
    check("signed-out browser session is denied",signedOut.status===401);
    command(["fill", "--page", page, "--selector", 'input[name="username"]', "--value-stdin"], member.username);
    command(["fill", "--page", page, "--selector", 'input[name="password"]', "--value-stdin"], password);
    click('button[type="submit"]'); wait("#app");
    for (const width of [1440, 390]) {
      act("viewport", "--width", String(width), "--height", "900", "--scale", "1", ...(width === 390 ? ["--mobile"] : []));
      act("goto", "--url", `${proxy}/?note=${visible}`); wait("#blocks"); act("wait", "--text", "Member visible marker.");
      if(width===390)click('button[aria-label="Toggle sidebar"]');
      untilUi(workspaceChrome(width===390?'.drawer':'#side'));
      check(`${width}px invited editor loads exact authorized workspace identity`, read('document.querySelector("#blocks").textContent.includes("Member visible marker.")')&&read(workspaceChrome(width===390?'.drawer':'#side')));
      if(width===390)key('Escape');
      const accessResult = JSON.parse(evaluate(`(async()=>{const restricted=await fetch("/api/notes/${hidden}");const settings=await fetch("/api/workspace/members");return JSON.stringify({restricted:restricted.status,settings:settings.status})})()`));
      check(`${width}px member cannot read restricted note or owner administration`, accessResult.restricted === 404 && accessResult.settings === 403);
    }
  }
  report.passed = true;
} catch (error) {
  if (page) { try { report.failureState = uiState(); } catch { report.failureStateUnavailable=true; /* closed transport: no DOM claim */ } }
  report.failures.push(error.message); report.passed = false; throw error;
} finally {
  for (const id of created) {
    try { const note = await api("GET", "/notes/" + id); await api("DELETE", "/notes/" + id, { rev: note.rev }); } catch { /* own disposable fixtures only */ }
  }
  try { await api("POST", "/logout"); } catch { /* fixture session cleanup */ }
  if (page) { try { command(["tab", "close", "--page", page]); } catch { /* browser may have closed */ } }
  if (profile) { try { command(["tab", "profile", "delete", "--profile", profile]); } catch { /* no shared profiles */ } }
  if (proxyProcess.exitCode === null) { proxyProcess.kill(); await once(proxyProcess, 'exit'); }
  const output = process.env.GRAPHSTEAD_EDITOR_REPORT || "test-results/editor-browser/editor-browser.json";
  mkdirSync(output.substring(0, output.lastIndexOf("/")), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
}
