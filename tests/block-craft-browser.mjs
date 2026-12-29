/** M2 real-app block craft acceptance against a disposable local acceptance receipt.
 * Set GRAPHSTEAD_BROWSER_CLI to the browser automation CLI (tab, eval, click commands).
 * Run: GRAPHSTEAD_ACCEPTANCE_RECEIPT=/protected/temp/receipt.json node tests/block-craft-browser.mjs
 * Only loopback TLS fixtures are accepted. No production fixtures or OS IME are used.
 */
import assert from "node:assert/strict";
import { spawnSync, fork } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import https from "node:https";
import { once } from "node:events";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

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
const created = [];
let page, profile, cookie = "", csrf = "";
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
const check = (name, condition) => { assert.ok(condition, name); report.checks.push(name); console.log(name); };
function captureDatabaseWaits(reason) {
  const sql="SELECT coalesce(json_agg(s),'[]') FROM (SELECT pid,application_name,backend_type,client_addr::text,client_port,state,wait_event_type,wait_event,extract(epoch from clock_timestamp()-query_start) AS query_age_seconds,extract(epoch from clock_timestamp()-xact_start) AS transaction_age_seconds,pg_blocking_pids(pid) AS blockers,CASE WHEN query ILIKE '%pg_advisory%' THEN 'advisory' WHEN ltrim(query) ILIKE 'SELECT%' THEN 'SELECT' WHEN ltrim(query) ILIKE 'INSERT%' THEN 'INSERT' WHEN ltrim(query) ILIKE 'UPDATE%' THEN 'UPDATE' WHEN ltrim(query) ILIKE 'DELETE%' THEN 'DELETE' ELSE 'other' END AS query_class FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) s";
  const result=spawnSync("docker",["compose","-p",receipt.project,"--project-directory",receipt.root,"-f",join(receipt.root,"compose.yml"),"exec","-T","db","psql","-U","wiki","-d","wiki","-A","-t","-c",sql],{encoding:"utf8",timeout:5000});
  const snapshot={reason,utc:new Date().toISOString(),available:result.status===0,waits:[],services:[]};
  if(result.status===0) {try {snapshot.waits=JSON.parse(result.stdout.trim());} catch {snapshot.available=false;}}
  for(const service of ["app","worker"]) {
    const address=spawnSync("docker",["inspect","--format","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",`${receipt.project}-${service}-1`],{encoding:"utf8",timeout:3000});
    if(address.status===0) snapshot.services.push({service,address:address.stdout.trim()});
  }
  (report.databaseDiagnostics ??= []).push(snapshot);
}
function isAuthorizedReadRetry(text) {
  try { return JSON.parse(text)?.detail === "Access changed; retry request"; }
  catch { return false; }
}
async function api(method, path, body, attempt=0) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = https.request(new URL("/api" + path, origin), {
      method, ca, agent: false, headers: { Origin: origin.origin, Cookie: cookie, "X-CSRF": csrf,
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) },
    }, (response) => {
      let text = ""; response.on("data", (chunk) => text += chunk);
      response.on("end", () => {
        if (response.headers["set-cookie"]) cookie = response.headers["set-cookie"][0].split(";", 1)[0];
        // The canonical read barrier explicitly asks for a fresh authorized read
        // after a concurrent policy change. Never retry a mutation/conflict.
        if(response.statusCode===409 && method==="GET" && attempt<3 && isAuthorizedReadRetry(text)) {
          (report.readRetries ??= []).push({path:path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,":synthetic-id"),attempt:attempt+1});
          setTimeout(()=>api(method,path,body,attempt+1).then(resolve,reject),100); return;
        }
        if (response.statusCode >= 400) return reject(new Error(`Synthetic API ${method} ${path}: ${response.statusCode}`));
        resolve(JSON.parse(text));
      });
    });
    request.on("error", reject);
    request.setTimeout(15000,()=>{
      captureDatabaseWaits(`timeout ${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,":synthetic-id")}`);
      request.destroy(new Error(`Synthetic API ${method} timed out after 15 seconds`));
    });
    request.end(data);
  });
}
async function open(body, name = "Editor check") {
  const title = name === "Product: Block editor field notes" ? name : `${name} ${Date.now()} ${created.length}`;
  const note = await api("POST", "/notes", { title, body });
  created.push(note.id);
  act("goto", "--url", `${proxy}/?note=${note.id}`);
  wait("#blocks");
  if (baseline) {
    if (body.replace(/^\ufeff/, "").trim()) wait(".blk [data-block-body] p, .blk [data-block-body] pre, .blk [data-block-body] h1");
    else wait('[contenteditable="true"]');
  } else {
    wait('#blocks [contenteditable="true"]');
    act("wait","--fn","!document.querySelector('#blocks')?.dataset.readonly && [...document.querySelectorAll('#blocks .rich-segment [contenteditable=\"true\"]')].length > 0");
    if (body.includes("```")) wait(".cm-content");
  }
  act("wait","--fn",`document.querySelector('#note-title')?.value===${JSON.stringify(title)} && !document.querySelector('[aria-label="Save page"]')?.hasAttribute('data-dirty')`);
  act("eval","--expression","new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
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

const baseline = process.argv.includes("--baseline");
const persistenceOnly=process.argv.includes("--persistence-only");
const output = "test-results/block-craft/" + (baseline ? "before" : persistenceOnly ? "persistence" : "after");
mkdirSync(output, { recursive: true });
report.contrast = [];
function contrastProbe(selector, kind) {
  const el = document.querySelector(selector);
  if (!el || !el.getClientRects().length) throw Error("Missing contrast surface " + selector);
  const rgba = s => { const v = s.match(/[\d.]+/g).map(Number), scale=s.startsWith("color(srgb ")?255:1; return [v[0]*scale,v[1]*scale,v[2]*scale,v[3] ?? 1]; };
  const blend = (top, bottom) => top.slice(0,3).map((v,i) => v*top[3]+bottom[i]*(1-top[3]));
  let background = [255,255,255];
  const ancestors = []; for(let n=el;n;n=n.parentElement) ancestors.unshift(n);
  for(const n of ancestors) {
    const style=getComputedStyle(n);
    if(Number(style.opacity)<.99 || style.visibility==="hidden") throw Error("Hidden contrast surface " + selector);
    background = blend(rgba(style.backgroundColor),background);
  }
  const css = getComputedStyle(el);
  if(kind === "focus" && (css.outlineStyle === "none" || parseFloat(css.outlineWidth)<2)) throw Error("Missing focus outline " + selector);
  const foreground = blend(rgba(kind === "focus" ? css.outlineColor : css.color),background);
  const lum = rgb => rgb.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
  const a=lum(foreground),b=lum(background),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05), minimum=kind === "text"?4.5:3;
  return {selector,kind,foreground,background,ratio:Math.round(ratio*100)/100,minimum,pass:ratio>=minimum};
}
const measure = (selector, kind="text") => {
  const result = read(`(${contrastProbe.toString()})(${JSON.stringify(selector)},${JSON.stringify(kind)})`);
  report.contrast.push(result); check(`${selector} ${kind} contrast ≥ ${result.minimum}:1`,result.pass);
};
try {
  csrf = (await api("POST", "/login", { username: access.username, password: access.password })).csrf;
  report.sourceRevision = (await api("GET", "/status")).revision;
  report.testedHead = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  assert.match(report.sourceRevision,/^[0-9a-f]{40}$/);
  const sameApp=spawnSync("git",["diff","--quiet",report.sourceRevision,report.testedHead,"--","frontend","app","Dockerfile","requirements.lock","compose.yml","nginx.conf"]);
  const cleanApp=spawnSync("git",["diff","--quiet","HEAD","--","frontend","app","Dockerfile","requirements.lock","compose.yml","nginx.conf"]);
  report.applicationTreeMatches=(report.sourceRevision === report.testedHead || sameApp.status === 0) && cleanApp.status===0;
  assert.ok(report.applicationTreeMatches,"The real app must match the head or its byte-identical application tree");
  profile = command(["tab", "profile", "create", "--label", "M2 block craft", "--scope", "isolated"]).profile.id;
  page = command(["tab", "create", "--url", proxy, "--profile", profile]).browserPageId;
  act("snapshot", "--interactive");
  command(["fill", "--page", page, "--selector", 'input[name="username"]', "--value-stdin"], access.username);
  command(["fill", "--page", page, "--selector", 'input[name="password"]', "--value-stdin"], access.password);
  click('button[type="submit"]'); wait("#app");
  const sample = "# Field notes\n\nA quiet place to shape an idea. Select a passage to format it, or use the block menu to keep writing.\n\n- [x] Gather observations\n- [ ] Share the next draft\n\n> Small details make useful tools feel calm.\n\n```javascript\nconst next = { clarity: true, noise: false };\nconsole.log(next);\n```\n\n| Focus | Next step |\n| --- | --- |\n| Editor | Refine interactions |\n| Notes | Preserve the source |\n\n---\n\nKeep every idea connected.";
  const demo = await open(baseline ? sample : sample.replace("```javascript\n", "```javascript\n// Keep every observation.\n"), "Product: Block editor field notes");
  report.captures = [];
  for (const width of persistenceOnly ? [] : [1440, 390]) {
    act("viewport", "--width", String(width), "--height", width === 390 ? "844" : "900", "--scale", "1", ...(width === 390 ? ["--mobile"] : []));
    for (const theme of ["light", "dark"]) {
      act("goto", "--url", `${proxy}/?note=${demo}`); wait("#blocks");
      if (!baseline) act("wait","--fn","document.querySelector('#note-title')?.value==='Product: Block editor field notes' && !document.querySelector('#blocks')?.dataset.readonly && [...document.querySelectorAll('#blocks .rich-segment [contenteditable=\"true\"]')].length > 0");
      if (read('document.documentElement.dataset.theme') !== theme) {
        if (width === 390) click('[aria-label="Toggle sidebar"]');
        click(width === 390 ? '.drawer .account-strip button:first-child' : '#side .account-strip button:first-child');
        if (width === 390) key("Escape");
      }
      act("hover", "--selector", baseline ? '.blk[data-t="p"]' : '#blocks .rich-segment .milkdown .editor');
      if (!baseline) act("wait","--fn","!document.querySelector('#blocks')?.dataset.readonly && !!document.querySelector('#blocks .rich-segment [contenteditable=\"true\"]')");
      check(`${width} ${theme} document stays within viewport`, read('document.documentElement.scrollWidth <= innerWidth'));
      const capture = act("screenshot");
      report.captures.push({ width, theme, capture });
      // The CLI returns an owned PNG path, copied by the outer evidence collector.
      if (!baseline) {
        if (baseline) {
          measure('.blk[data-t="p"] .block-add',"control");
          if(width === 1440) measure('.blk[data-t="p"] .block-handle',"control");
          else check("touch uses actual move menu instead of a drag-only grip", read('getComputedStyle(document.querySelector(\'.blk[data-t="p"] .block-handle\')).display==="none"'));
          measure('.blk[data-t="p"] .block-action-trigger',"control");
          act("focus","--selector",'.blk[data-t="p"] .block-add'); key("Tab");
          measure('.blk[data-t="p"] .block-action-trigger',"focus");
          click('.blk[data-t="p"] .block-action-trigger');
          measure('.block-actions .it:not([data-disabled])');
          measure('.block-actions .block-shortcut'); key("Escape");
          click('.blk[data-t="p"] [data-block-body]'); wait('[contenteditable="true"]');
        } else {
          measure('#blocks .rich-segment .milkdown .editor');
        }
        click(baseline ? '.blk[data-t="p"] [data-block-body]' : '#blocks .rich-segment .milkdown .editor'); wait('[contenteditable="true"]');
        key("Meta+A"); type("/");
        act("wait", "--selector", '.block-command-option');
        check(`${width} ${theme} slash has descriptive grouped options`, read('document.querySelectorAll(".block-command-heading").length===3 && [...document.querySelectorAll(".block-command-option")].every(n=>n.querySelector("svg")&&n.querySelector("small")?.textContent.length>8)'));
        check(`${width} ${theme} slash fits viewport`, read('(()=>{const r=document.querySelector(".milkdown-slash-menu").getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.width>200})()'));
        check(`${width} ${theme} slash clears fixed workspace chrome`, read('(()=>{const r=document.querySelector(".milkdown-slash-menu").getBoundingClientRect(),s=document.querySelector("#main > .scroll").getBoundingClientRect();return r.top>=s.top+7 && r.bottom<=s.bottom-7})()'));
        measure('.block-command-heading');
        measure('.block-command-option.active strong');
        measure('.block-command-option.active small');
        measure('.block-command-option:not(.active) small');
        measure('.block-command-option.active .block-command-icon',"control");
        measure('.block-command-hint');
        report.captures.push({ width, theme, surface: "slash", capture: act("screenshot") });
        key("Escape");
        check(`${width} ${theme} Escape keeps a literal slash`, editorText() === "/");
        check(`${width} ${theme} Escape closes menu without finishing editor`, !visibleMenu() && read('!!document.querySelector(\'[contenteditable="true"]\')'));
        key("Meta+A"); type("Passage tail");
        for(let i=0;i<12;i++) key("ArrowLeft");
        for(let i=0;i<7;i++) key("Shift+ArrowRight");
        wait('.milkdown-toolbar button[aria-label="Bold"]');
        measure('.milkdown-toolbar .toolbar-item',"control");
        report.captures.push({width,theme,surface:"selection",capture:act("screenshot")});
        click('.milkdown-toolbar button[aria-label="Bold"]');
        wait('.editor strong');
        measure('.milkdown-toolbar .toolbar-item.active',"control");
        check(`${width} ${theme} selected text keeps its neutral language`, read('document.querySelector(".editor").getAttribute("lang")==="" && document.querySelector(".block-editor-session").lang==="en"'));
        key("Escape");
        // Return to the saved synthetic sample before the next matrix case.
        act("goto", "--url", `${proxy}/?note=${demo}`); wait("#blocks");
        if (baseline) wait('.blk[data-t="code"] [data-block-body] pre code');
        else {
          wait('#blocks .rich-segment [contenteditable="true"]');
          wait('.cm-content');
        }
        act("wait","--fn","!document.querySelector('[aria-label=\"Save page\"]')?.hasAttribute('data-dirty')");
        act("eval","--expression","new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
        if (baseline) { act("focus", "--selector", '.blk[data-t="code"]'); key("Enter"); }
        else act("eval","--expression","document.querySelector('.milkdown-code-block')?.scrollIntoView({block:'center'})");
        wait('.cm-content');
        check(`${width} ${theme} code language and copy are actual controls`, read('!!document.querySelector(".milkdown-code-block .language-button") && !!document.querySelector(".milkdown-code-block .copy-button")'));
        check(`${width} ${theme} code UI is English and code data is neutral`, read('document.querySelector(".copy-button").closest("[lang]").getAttribute("lang")==="en" && document.querySelector(".cm-content").closest("[lang]").getAttribute("lang")===""'));
        measure('.milkdown-code-block .language-button');
        measure('.milkdown-code-block .copy-button');
        check(`${width} ${theme} CodeMirror styles use current CSP nonce`, read('(()=>{const s=[...document.querySelectorAll("style")].filter(n=>n.textContent.includes(".cm-content"));return s.length>0 && s.every(n=>n.nonce===document.querySelector(\'meta[name="style-nonce"]\').content)})()'));
        act("wait", "--selector", ".cm-line span");
        const tokens=read('[...document.querySelectorAll(".cm-line")].flatMap((line,i)=>[...line.children].map((n,j)=>".cm-line:nth-child("+(i+1)+") > span:nth-child("+(j+1)+")"))');
        for(const selector of tokens) measure(selector);
        check(`${width} ${theme} comment syntax is visibly highlighted`, read('[...document.querySelectorAll(".cm-line span")].some(n=>n.textContent.includes("observation") && getComputedStyle(n).fontStyle==="italic")'));
        const geometry=read('(()=>{const rect=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right}};const scroller=document.querySelector(".cm-scroller"),area=document.querySelector(".scroll");return {area:rect(".scroll"),content:rect(".cm-content"),viewport:rect(".cm-scroller"),tools:rect(".milkdown-code-block .tools"),overflowX:getComputedStyle(scroller).overflowX,codeWidth:scroller.scrollWidth,visibleWidth:scroller.clientWidth,documentWidth:document.documentElement.scrollWidth,windowWidth:innerWidth,windowHeight:innerHeight,pageWidth:area.scrollWidth,pageViewportWidth:area.clientWidth}})()');
        (report.codeGeometry ??= []).push({width,theme,...geometry});
        check(`${width} ${theme} code viewport and tools are inside the visible scroll area`,[geometry.viewport,geometry.tools].every(r=>r.top>=Math.max(geometry.area.top,0)&&r.bottom<=Math.min(geometry.area.bottom,geometry.windowHeight)&&r.left>=0&&r.right<=geometry.windowWidth));
        check(`${width} ${theme} intrinsic code width stays in its horizontal scroller`,geometry.overflowX==="auto"&&geometry.documentWidth<=geometry.windowWidth&&geometry.pageWidth===geometry.pageViewportWidth);
        report.captures.push({width,theme,surface:"code",capture:act("screenshot")});
        key("Escape");
      }
    }
  }
  if (!baseline) {
    const prefix="\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n", suffix="\r\n\r\n[[Synthetic target|Cafe\u0301]]\r\n";
    const table=await open(prefix+"| First | Second |\r\n| --- | --- |\r\n| Alpha | Beta |"+suffix,"Table persistence");
    wait('.milkdown-table-block td p');
    click('.milkdown-table-block td p'); type(" Edited");
    const tableSaved=await save(table);
    report.syntheticTablePersistence={body:tableSaved.body,prefix:tableSaved.body.startsWith(prefix),suffix:tableSaved.body.endsWith(suffix)};
    check("real table save preserves BOM/frontmatter/wiki/CRLF neighbors",tableSaved.body.startsWith(prefix)&&tableSaved.body.endsWith(suffix)&&tableSaved.body.includes("Alpha Edited")&&tableSaved.body.includes("Beta"));
    act("reload"); wait("#blocks"); wait('.milkdown-table-block td p');
    check("real table edit survives reload",read('document.querySelector(".milkdown-table-block").textContent.includes("Alpha Edited")'));
    const checklist=await open(prefix+"- [ ] A task"+suffix,"Checklist persistence");
    wait('.label.unchecked'); click('.list-item .label-wrapper');
    const taskSaved=await save(checklist);
    check("real checklist save preserves exact source neighbors",taskSaved.body.startsWith(prefix)&&taskSaved.body.endsWith(suffix)&&/\[[xX]\] A task/.test(taskSaved.body));
    act("reload"); wait("#blocks"); wait('.label.checked');
    check("real checklist state survives reload",read('!!document.querySelector(".label.checked")'));
    const codeNote=await open(prefix+"```javascript\r\nconst point = 1;\r\n```"+suffix,"Code caret persistence");
    wait('.cm-content');
    const point=read('(()=>{const line=document.querySelector(".cm-content .cm-line");const walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT);let rem=6,node;while((node=walker.nextNode())){const len=node.textContent.length;if(rem<=len){const r=document.createRange();r.setStart(node,rem);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x+.5,y:b.y+b.height/2}}rem-=len;}throw Error("code offset missing")})()');
    act("mouse","click","--x",String(point.x),"--y",String(point.y)); wait(".cm-content");
    type("X");
    const codeSaved=await save(codeNote);
    report.syntheticCodePersistence={body:codeSaved.body,prefix:codeSaved.body.startsWith(prefix),suffix:codeSaved.body.endsWith(suffix)};
    check("real code click caret targets code instead of controls",codeSaved.body.includes("const Xpoint = 1;")&&codeSaved.body.includes("```javascript"));
    check("real code edit preserves exact source neighbors",codeSaved.body.startsWith(prefix)&&codeSaved.body.endsWith(suffix));
    const longLine='const detail = "'+"Every synthetic column remains reachable. ".repeat(12)+'";';
    const longNote=await open(prefix+"```javascript\r\n"+longLine+"\r\n```"+suffix,"Long code persistence");
    wait('.cm-content');
    const start=read('(()=>{const line=document.querySelector(".cm-content .cm-line");const walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT);const node=walker.nextNode();const r=document.createRange();r.setStart(node,0);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x+.5,y:b.y+b.height/2}})()');
    act("mouse","click","--x",String(start.x),"--y",String(start.y));wait(".cm-content");
    key("End");act("wait","--fn","document.querySelector('.cm-scroller').scrollLeft>0");
    const right=read("document.querySelector('.cm-scroller').scrollLeft");
    key("Home");act("wait","--fn",`document.querySelector('.cm-scroller').scrollLeft<${right}`);
    const left=read("document.querySelector('.cm-scroller').scrollLeft");
    check("real long code reaches last and first columns with keyboard",right>left);
    key("End");type("Z");
    report.longCodeCursorBeforePaint=read('(()=>{const rect=n=>{const r=n?.getBoundingClientRect();return r&&{left:r.left,right:r.right,top:r.top,bottom:r.bottom}};const selection=getSelection();return {cursor:rect(document.querySelector(".cm-cursor-primary")),selection:selection?.rangeCount?rect(selection.getRangeAt(0)):null}})()');
    act("wait","--fn",'(()=>{const cursor=document.querySelector(".cm-cursor-primary"),viewport=document.querySelector(".cm-scroller");if(!cursor||!viewport)return false;const c=cursor.getBoundingClientRect(),v=viewport.getBoundingClientRect();return c.left>=v.left&&c.right<=v.right&&c.top>=v.top&&c.bottom<=v.bottom})()');
    const caret=read('(()=>{const rect=n=>{const r=n.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}};return {cursor:rect(document.querySelector(".cm-cursor-primary")),viewport:rect(document.querySelector(".cm-scroller")),documentWidth:document.documentElement.scrollWidth,width:innerWidth}})()');
    report.longCodeScroll={right,left,...caret};
    check("real long-code caret remains inside its scroll viewport",caret.cursor.left>=caret.viewport.left&&caret.cursor.right<=caret.viewport.right&&caret.cursor.top>=caret.viewport.top&&caret.cursor.bottom<=caret.viewport.bottom);
    check("real long-code scrolling does not overflow the document",caret.documentWidth<=caret.width);
    const longSaved=await save(longNote);
    check("real long-code save preserves every column and exact source neighbors",longSaved.body===prefix+"```javascript\r\n"+longLine+"Z\r\n```"+suffix);
    act("reload");wait('.cm-content');
    check("real long code survives reload without lost columns",read('document.querySelector(".cm-content").textContent').trimEnd()===longLine+"Z");
  }
  if (!baseline && process.env.GRAPHSTEAD_A1_STATUS === "1") {
    const body="\ufeff---\r\nkind: synthetic\r\n---\r\n\r\nCanonical integration Cafe\u0301.\r\n\r\n[[Synthetic target|Exact source]]\r\n";
    const note=await api("POST","/notes",{title:"Synthetic M2 A1 status",body});created.push(note.id);
    const before=await api("GET",`/notes/${note.id}`);let status,attempts=0;
    const deadline=Date.now()+90000;
    do {
      status=await api("GET",`/notes/${note.id}/knowledge`);attempts++;
      if(status.indexed&&status.state==="ready")break;
      await new Promise(resolve=>setTimeout(resolve,250));
    }while(Date.now()<deadline);
    const after=await api("GET",`/notes/${note.id}`);
    const digest=createHash("sha256").update(body,"utf8").digest("hex");
    report.knowledgeStatus={revision:status.revision,indexed:status.indexed,state:status.state,projectionRevision:status.projection?.revision,bodyDigestMatches:status.projection?.content_sha256===digest,derivedEnabled:status.derived?.enabled,maxAttempts:status.max_attempts,polls:attempts};
    check("A1 status reaches ready at the saved canonical revision",status.indexed&&status.state==="ready"&&status.revision===before.rev&&status.projection?.revision===before.rev);
    check("A1 projection hashes the exact BOM CRLF wiki source",status.projection?.content_sha256===digest);
    check("A1 indexing preserves source title revision and disabled derived work",after.body===body&&after.title===before.title&&after.rev===before.rev&&status.derived?.enabled===false&&status.max_attempts===6);
  }
  if (!baseline && process.env.GRAPHSTEAD_M2_LANGUAGE === "1") {
    const note=await api("POST","/notes",{title:"연구 日本語",body:"\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n다국어 language fixture.\r\n\r\n[[Synthetic target|별]]\r\n"});
    created.push(note.id);
    const annotations=await api("GET",`/notes/${note.id}/annotations`);
    await api("PUT",`/notes/${note.id}/annotations`,{...annotations.manual,tags:["태그 日本語"],categories:["분류 日本語"]});
    act("goto","--url",`${proxy}/?note=${note.id}`); wait("#blocks");
    const result=spawnSync(process.execPath,["tests/workspace-language-browser.mjs",page,note.id],{stdio:"inherit",timeout:600000});
    assert.equal(result.status,0,"M1 language regression must pass");
    report.language=JSON.parse(readFileSync("test-results/workspace-language/browser.json","utf8"));
  }
  report.console = act("console", "--limit", "50");
  check("no CSP style rejection in captured console", !JSON.stringify(report.console).includes("Refused to apply inline style"));
  report.passed = true;
} catch (error) {
  if(page) { try { report.failureState=read('({alert:document.querySelector("[role=alert]")?.textContent,app:!!document.querySelector("#app"),login:!!document.querySelector(".login-pane"),activeType:document.querySelector(".blk.edit")?.dataset.t,selection:getSelection()?.toString()})'); report.console=act("console","--limit","50"); } catch { /* failed fixture context */ } }
  report.failures.push(error.message); report.passed = false; throw error;
} finally {
  for (const id of created) {
    try { const note = await api("GET", "/notes/" + id); await api("DELETE", "/notes/" + id, { rev: note.rev }); } catch { /* own disposable fixtures only */ }
  }
  try { await api("POST", "/logout"); } catch { /* fixture session cleanup */ }
  if (page) { try { command(["tab", "close", "--page", page]); } catch { /* browser may have closed */ } }
  if (profile) { try { command(["tab", "profile", "delete", "--profile", profile]); } catch { /* owned profile only */ } }
  if (proxyProcess.exitCode === null) { proxyProcess.kill(); await once(proxyProcess, 'exit'); }
  writeFileSync(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
}
