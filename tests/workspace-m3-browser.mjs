/** M3 synthetic browser acceptance against a disposable local acceptance receipt.
 * Set GRAPHSTEAD_BROWSER_CLI to the browser automation CLI (tab, eval, click commands).
 * Also set GRAPHSTEAD_PLAYWRIGHT_MODULE and GRAPHSTEAD_CHROMIUM as for the isolated
 * browser suite: focused-document keyboard contrast uses a native Chromium context.
 * Run: GRAPHSTEAD_ACCEPTANCE_RECEIPT=/protected/temp/receipt.json node tests/workspace-m3-browser.mjs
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
report.contrast=[];
function contrast(selector,kind='text'){const result=read(`(${contrastProbe.toString()})(${JSON.stringify(selector)},${JSON.stringify(kind)})`);report.contrast.push(result);check(`${selector} ${kind} contrast ≥ ${result.minimum}:1`,result.pass);}
const output=process.env.GRAPHSTEAD_M3_REPORT_DIR||"test-results/m3-search/real";
let nativeBrowser;
mkdirSync(output,{recursive:true});
report.captures=[];
async function create(title,body) {const note=await api('POST','/notes',{title,body});created.push(note.id);return note.id;}
function search(scope='pages') {
  key('Control+k');wait('.command-search');
  if(scope==='content')click('.command-scope button:nth-child(2)');
}
function field(value) {command(['fill','--page',page,'--selector','.search .q input','--value',value]);}
function contentSearch(value) {field(value);click('.search .seg button:nth-child(2)');click('.search .opts > button');}
function capture(width,theme,surface) {report.captures.push({width,theme,surface,capture:act('screenshot')});}
function bounds(selector,width,height) {
  return read(`(()=>{const r=document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();return !!r&&r.left>=-1&&r.right<=${width}+1&&r.top>=-1&&r.bottom<=${height}+1})()`);
}
async function nativeFocus(width,theme,filter,noteId,heading='# Field journal') {
  const context=await nativeBrowser.newContext({viewport:{width,height:width===390?844:900},deviceScaleFactor:1});
  try{
    // Reuse this controller's legitimately issued owner session; no extra login.
    await context.addCookies([{name:'wiki-editor',value:cookie.slice(cookie.indexOf('=')+1),url:proxy,httpOnly:true,sameSite:'Strict'}]);
    await context.addInitScript(theme=>{localStorage.setItem('wiki-theme',theme);localStorage.setItem('graphstead-lang','en')},theme);
    const nativePage=await context.newPage();await nativePage.goto(proxy);await nativePage.locator('#app').waitFor();
    await nativePage.keyboard.press('Control+k');await nativePage.locator('.q input').fill(filter);
    await nativePage.evaluate(()=>document.addEventListener('keydown',function capture(event){if(event.key==='Tab'){window.__m3TrustedTab=event.isTrusted;document.removeEventListener('keydown',capture,true)}},true));
    await nativePage.keyboard.press('Tab');await nativePage.keyboard.press('Tab');
    const focus=await nativePage.locator('.command-scope button[aria-pressed=true]').evaluate(button=>({documentFocused:document.hasFocus(),active:button===document.activeElement,focusVisible:button.matches(':focus-visible'),keyboardTrusted:window.__m3TrustedTab}));
    (report.keyboardFocus??=[]).push({width,theme,...focus});
    check(`${width} ${theme} native focused-document Tab reaches the scope button`,focus.documentFocused&&focus.active&&focus.focusVisible&&focus.keyboardTrusted===true);
    const sample=await nativePage.evaluate(`(${contrastProbe.toString()})('.command-scope button[aria-pressed=true]','focus')`);
    report.contrast.push({...sample,width,theme,surface:'native-keyboard'});check(`${width} ${theme} native keyboard focus contrast ≥3:1`,sample.pass);
    const path=output+`/${width}-${theme}-keyboard-focus.png`;await nativePage.screenshot({path});report.captures.push({width,theme,surface:'keyboard-focus',capture:{path,format:'png',native:true}});
    const selectedId=await nativePage.locator('.quick-page[aria-selected=true]').getAttribute('data-note-id');
    await nativePage.locator('.q input').focus();await nativePage.keyboard.press('Enter');await nativePage.locator('#note-title').waitFor();
    await nativePage.locator('[aria-label="Editing mode"] button:first-child').click();await nativePage.locator('#blocks').waitFor();
    check(`${width} ${theme} native keyboard opens the actual stable note`,selectedId===noteId&&await nativePage.locator('#note-title').inputValue()===filter&&await nativePage.locator('[aria-label="Editing mode"] [aria-checked=true]').textContent()==='Editor');
    await nativePage.getByRole('button',{name:'Toggle knowledge inspector'}).click();
    const inspector=width===390?'.sheet .ctx':'#context .ctx';
    await nativePage.locator(inspector+' [role=tab]').filter({hasText:'Connections'}).click();
    const summary=inspector+' .knowledge-section:nth-of-type(2) summary';await nativePage.locator(summary).waitFor();
    await nativePage.evaluate(()=>{window.__m3TrustedInspectorTab=null;document.addEventListener('keydown',function capture(event){if(event.key==='Tab'){window.__m3TrustedInspectorTab=event.isTrusted;document.removeEventListener('keydown',capture,true)}},true)});
    // Selecting Connections already establishes focus inside this inspector.
    // Continue through its normal Tab order rather than cycling to the sidebar.
    for(let step=0;step<12;step++){
      if(await nativePage.locator(summary).evaluate(n=>n===document.activeElement))break;
      await nativePage.keyboard.press('Tab');
    }
    const inspectorFocus=await nativePage.locator(summary).evaluate(n=>({documentFocused:document.hasFocus(),active:n===document.activeElement,focusVisible:n.matches(':focus-visible'),keyboardTrusted:window.__m3TrustedInspectorTab}));
    (report.keyboardFocus??=[]).push({width,theme,surface:'inspector',...inspectorFocus});
    check(`${width} ${theme} focused-document Tab reaches inspector disclosure`,inspectorFocus.documentFocused&&inspectorFocus.active&&inspectorFocus.focusVisible&&inspectorFocus.keyboardTrusted===true);
    const inspectorSample=await nativePage.evaluate(`(${contrastProbe.toString()})(${JSON.stringify(summary)},'focus')`);
    report.contrast.push({...inspectorSample,width,theme,surface:'native-keyboard'});check(`${width} ${theme} native inspector focus contrast ≥3:1`,inspectorSample.pass);
    await nativePage.locator(inspector+' [role=tab]').filter({hasText:'Outline'}).click();
    const toc=nativePage.locator(inspector+' .toc button').first();await toc.waitFor();
    for(let step=0;step<10;step++){if(await toc.evaluate(n=>n===document.activeElement))break;await nativePage.keyboard.press('Tab');}
    check(`${width} ${theme} focused keyboard reaches the TOC heading`,await toc.evaluate(n=>document.hasFocus()&&n===document.activeElement));
    await nativePage.evaluate(()=>{window.__m3TrustedTocEnter=null;document.addEventListener('keydown',function capture(event){if(event.key==='Enter'){window.__m3TrustedTocEnter=event.isTrusted;document.removeEventListener('keydown',capture,true)}},true)});
    await nativePage.keyboard.press('Enter');await nativePage.locator('.source-live textarea').waitFor();
    await nativePage.waitForFunction(()=>document.activeElement===document.querySelector('.source-live textarea'));
    const selection=await nativePage.locator('.source-live textarea').evaluate(n=>({documentFocused:document.hasFocus(),active:n===document.activeElement,trustedEnter:window.__m3TrustedTocEnter,text:n.value.slice(n.selectionStart,n.selectionEnd)}));
    (report.tocKeyboard??=[]).push({width,theme,...selection});
    check(`${width} ${theme} native TOC focuses and selects exact CRLF-backed heading`,selection.documentFocused&&selection.active&&selection.trustedEnter===true&&selection.text===heading);
  }finally{await context.close();}
}
try {
  const {chromium}=await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE||'playwright');
  nativeBrowser=await chromium.launch({headless:true,executablePath:process.env.GRAPHSTEAD_CHROMIUM});
  csrf=(await api('POST','/login',{username:access.username,password:access.password})).csrf;
  report.sourceRevision=(await api('GET','/status')).revision;
  report.testedHead=spawnSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim();
  check('exact application head matches controller',report.sourceRevision===report.testedHead);
  const suffix=randomBytes(4).toString('hex');
  const beta=await create('M3 field reference '+suffix,'# Field reference\r\n\r\nA telescope surveys the quiet coastal observatory.\r\n');
  const marker='M3Needle'+suffix;
  const body='\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Field journal\r\n\r\n'+marker+' Cafe\u0301. [[id:'+beta+'|Field reference]]\r\n\r\n## Observations\r\nQuiet coastal observatory notes.\r\n';
  const alpha=await create('M3 field journal '+suffix,body);
  const gamma=await create('M3 incoming reference '+suffix,'A synthetic incoming link [[id:'+alpha+'|Field journal]].');
  const hiddenTitle='M3 owner-only '+suffix,hiddenMarker='M3PrivateNeedle'+suffix;
  const hidden=await create(hiddenTitle,hiddenMarker);
  await api('PUT',`/notes/${hidden}/permissions`,{restricted:true,parent_id:null,grants:[]});
  const password=randomBytes(24).toString('base64url');
  const member=await api('POST','/workspace/users',{username:'Synthetic M3 member '+suffix,password,role:'editor'});
  for(let i=0;i<120;i++){
    const n=await api('GET','/notes/'+alpha),b=await api('GET','/notes/'+beta),g=await api('GET','/notes/'+gamma);
    if(n.indexed===n.rev&&b.indexed===b.rev&&g.indexed===g.rev)break;
    if(i===119)throw Error('Synthetic index did not converge');
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  profile=command(['tab','profile','create','--label','M3 command acceptance','--scope','isolated']).profile.id;
  page=command(['tab','create','--url',proxy,'--profile',profile]).browserPageId;
  act('snapshot','--interactive');
  evaluate("localStorage.setItem('graphstead-lang','en');location.reload()");wait('input[name="password"]');
  if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE)assert.ok(receipt.project.startsWith('graphstead-acceptance-isolated-controller-'),'Negative controls are synthetic-only');
  if(process.env.GRAPHSTEAD_LANGUAGE_NEGATIVE!=='missing-username')command(['fill','--page',page,'--selector','input[name="username"]','--value-stdin'],access.username);
  check('genuine supplied owner username is filled before normal login',read('document.querySelector("input[name=username]").value')===access.username);
  command(['fill','--page',page,'--selector','input[name="password"]','--value-stdin'],access.password);
  click('button[type="submit"]');wait('#app');
  if(process.env.GRAPHSTEAD_M3_LANGUAGE_ONLY==="1"){
    const languageId=await create("연구 日本語","\ufeff# 다국어\r\n\r\nCafe\u0301 日本語 English.\r\n");
    const languageDir=output+"/language";
    const result=spawnSync(process.execPath,["tests/workspace-language-browser.mjs",page,languageId],{env:{...process.env,GRAPHSTEAD_LANGUAGE_REPORT_DIR:languageDir},encoding:"utf8",timeout:600000});
    writeFileSync(output+"/language-controller.log",result.stdout+result.stderr);
    const languageReport=JSON.parse(readFileSync(languageDir+"/browser.json","utf8"));report.language=languageReport;
    check("selected-locale language controller passes",result.status===0&&languageReport.pass);
  }else{
  for(const width of [1440,390])for(const theme of ['light','dark']){
    const height=width===390?844:900;
    act('viewport','--width',String(width),'--height',String(height),'--scale','1',...(width===390?['--mobile']:[]));
    if(read('document.documentElement.dataset.theme')!==theme){
      if(width===390)click('button[aria-label="Toggle sidebar"]');
      click(width===390?'.drawer .account-strip button:first-child':'#side .account-strip button:first-child');
      if(width===390)click('.drawer button[aria-label="Close sidebar"]');
    }
    const previousMode=read(`document.querySelector('[aria-label="Editing mode"] [aria-checked=true]')?.textContent.trim()||'Editor'`);
    search();field('M3 field journal '+suffix);wait(`.quick-page[data-note-id="${alpha}"]`);
    check(`${width} ${theme} quick switch has a live stable ID`,read(`document.querySelectorAll('.quick-page').length`)===1);
    check(`${width} ${theme} quick dialog fits viewport`,bounds('.search',width,height));capture(width,theme,'quick');
    contrast('.command-scope button[aria-pressed=true]');contrast('.command-scope button[aria-pressed=false]');contrast('.quick-page[aria-selected=true] b');contrast('.command-state');
    await nativeFocus(width,theme,'M3 field journal '+suffix,alpha);
    act('focus','--selector','.search .q input');
    key('Enter');act('wait','--fn',`document.querySelector('#note-title')?.value===${JSON.stringify('M3 field journal '+suffix)}&&!document.querySelector('.search')`);
    check(`${width} ${theme} quick switching intentionally retains selected user mode`,read(`document.querySelector('[aria-label="Editing mode"] [aria-checked=true]')?.textContent.trim()` )===previousMode);
    if(process.env.GRAPHSTEAD_M3_LEGACY_MODE_NEGATIVE==='1'&&previousMode==='Source'){
      check('negative control: legacy Blocks assumption fails when Source is retained',read(`!!document.querySelector('#blocks')`));
    }
    click('[aria-label="Editing mode"] button:first-child');wait('#blocks');
    check(`${width} ${theme} explicit Editor action establishes Blocks mode`,read(`document.querySelector('[aria-label="Editing mode"] [aria-checked=true]')?.textContent.trim()`)==='Editor');
    click('[aria-label="Toggle knowledge inspector"]');
    const ctx=width===390?'.sheet .ctx':'#context .ctx';wait(ctx+' .tabs');click(ctx+' .tabs [role="tab"]:nth-child(2)');wait(ctx+' summary');
    check(`${width} ${theme} outgoing target is scoped and reachable`,read(`!!document.querySelector(${JSON.stringify(ctx+` [data-note-id="${beta}"]`)})`));
    check(`${width} ${theme} incoming link comes from the scoped service`,read(`!!document.querySelector(${JSON.stringify(ctx+` .bl[data-note-id="${gamma}"]`)})`));
    const summary=ctx+' .knowledge-section:nth-of-type(2) summary';
    // The outgoing disclosure is the second native section after the graph.
    act('focus','--selector',summary);key('Enter');
    check(`${width} ${theme} outgoing keyboard collapse works`,read(`!document.querySelector(${JSON.stringify(summary)})?.parentElement.open`));key('Space');
    contrast(summary);
    capture(width,theme,'inspector');
    click(ctx+' .tabs [role="tab"]:nth-child(3)');
    const toc=ctx+' .toc button';wait(toc);click(toc);
    if(width===1440)click('[aria-label="Toggle knowledge inspector"]');
    wait('.source-live textarea');
    check(`${width} ${theme} TOC explicitly establishes Source mode`,read(`document.querySelector('[aria-label="Editing mode"] [aria-checked=true]')?.textContent.trim()`)==='Source');
    check(`${width} ${theme} TOC selects source without altering canonical bytes`,(await api('GET','/notes/'+alpha)).body===body);
    search('content');contentSearch(marker);wait(`.search .res[data-note-id="${alpha}"]`);
    click(`.search .res[data-note-id="${alpha}"]`);wait('.search .cite');
    check(`${width} ${theme} keyword response does not invent semantic index outage`,read(`!document.querySelector('.search .command-state')?.textContent.includes('unavailable')`));
    check(`${width} ${theme} server snippet and indexed version are shown`,read(`document.querySelector('.search .res')?.textContent.includes(${JSON.stringify(marker)})`)&&read(`document.querySelector('.search .res .src')?.textContent.includes('Indexed v1')`));
    check(`${width} ${theme} content dialog fits viewport`,bounds('.search',width,height));capture(width,theme,'content');
    contrast('.search .res .src');contrast('.search .cite .pri');contrast('.search .command-state');
    key('Escape');wait('.source-live textarea');
  }
  // Actual semantic API mode: inspect provenance, never substitute a provider.
  search('content');field('telescope quiet coastal observatory');click('.search .seg button:nth-child(3)');click('.search .opts > button');
  act('wait','--fn',`document.querySelector('.search [role=listbox]')?.getAttribute('aria-busy')==='false' && !!(document.querySelector('.search .res') || document.querySelector('.search [role=alert]') || document.querySelector('.search .none'))`);
  check('semantic mode reports a successful actual service outcome',read(`!document.querySelector('.search [role=alert]')&&document.querySelectorAll('.search .res').length>0`));key('Escape');
  const after=await api('GET','/notes/'+alpha);
  check('search and inspector preserve exact BOM CRLF source title and revision',after.body===body&&after.rev===1&&after.title==='M3 field journal '+suffix);
  // Use a separate real member session; no derived/display-name identity guesses.
  click('button[aria-label="Toggle sidebar"]');click('.drawer [aria-label="Account menu"]');
  check("account menu has one localized Sign out action",read('(()=>{const matches=document.querySelectorAll(".pop [role=menuitem].del");return matches.length===1&&matches[0].textContent.trim()===(document.documentElement.lang==="ko"?"로그아웃":"Sign out")})()'));
  click('.pop [role="menuitem"].del');wait('input[name="password"]');
  check("sign out removes the authenticated UI",read('!document.querySelector("#app")&&!!document.querySelector(".login-pane")'));
  const signedOut=JSON.parse(evaluate('(async()=>JSON.stringify({status:(await fetch("/api/session")).status}))()'));
  check("signed-out browser session is denied",signedOut.status===401);
  command(['fill','--page',page,'--selector','input[name="username"]','--value-stdin'],member.username);
  command(['fill','--page',page,'--selector','input[name="password"]','--value-stdin'],password);
  click('button[type="submit"]');wait('#app');search();field(hiddenTitle);
  check('member quick switch contains no restricted title metadata',read(`document.querySelectorAll('.search .res').length===0&&!document.querySelector('.search').textContent.includes(${JSON.stringify(hiddenTitle)})`));key('Escape');
  search('content');contentSearch(hiddenMarker);act('wait','--fn',`document.querySelector('.search [role=listbox]')?.getAttribute('aria-busy')==='false'`);
  check('member content search contains no restricted snippets',read(`document.querySelectorAll('.search .res').length===0&&!document.querySelector('.search').textContent.includes(${JSON.stringify(hiddenMarker)})`));
  field(marker);click('.search .opts > button');wait(`.search .res[data-note-id="${alpha}"]`);click(`.search .res[data-note-id="${alpha}"]`);wait('.search .cite');
  await api('PUT',`/notes/${alpha}/permissions`,{restricted:true,parent_id:null,grants:[]});
  evaluate('window.dispatchEvent(new Event("focus"))');
  act('wait','--fn',`!document.querySelector('.search .cite')&&!document.querySelector('.search .res[data-note-id="${alpha}"]')`);
  check('live permission refresh removes stale search and preview metadata',read(`!document.querySelector('.search').textContent.includes(${JSON.stringify('M3 field journal '+suffix)})`));
  const denied=JSON.parse(evaluate(`(async()=>JSON.stringify({status:(await fetch('/api/notes/${alpha}')).status}))()`));
  check('revoked member cannot read the formerly visible source',denied.status===404);
  }
  report.passed=true;
}catch(error){report.passed=false;report.failures.push(error.message);throw error;}
finally{
  if(nativeBrowser)await nativeBrowser.close();
  for(const id of created){try{const note=await api('GET','/notes/'+id);await api('DELETE','/notes/'+id,{rev:note.rev});}catch{/* own disposable fixtures only */}}
  try{await api('POST','/logout');}catch{}
  if(page){try{command(['tab','close','--page',page]);}catch{}}
  if(profile){try{command(['tab','profile','delete','--profile',profile]);}catch{}}
  if(proxyProcess.exitCode===null){proxyProcess.kill();await once(proxyProcess,'exit');}
  writeFileSync(output+'/report.json',JSON.stringify(report,null,2)+'\n');
}
