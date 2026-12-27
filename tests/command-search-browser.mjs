/** Deterministic isolated M3 UI tests. Injected APIs are not real persistence proof. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../frontend/", import.meta.url)), loader: "tsx", contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import * as Dialog from '@radix-ui/react-dialog';
import {CommandSearch} from './presentation/command-search';import {KnowledgeSection} from './presentation/knowledge-section';import {App as Workspace} from './presentation/workspace';
import '../app/static/tokens.css';import '../app/static/components.css';import '../app/static/workspace.css';import '../app/static/integration.css';import '../app/static/workspace-shell.css';
const notes=[{id:'alpha',title:'Alpha Café 한국어',rev:1,indexed:1,body:'\\ufeff# Alpha\\r\\n\\r\\nCafe\\u0301 [[Beta]]\\r\\n\\r\\n## Later\\r\\n',updated:'2026-12-27'},{id:'beta',title:'Beta [literal]',rev:2,indexed:2,body:'Beta source.',updated:'2026-12-27'},{id:'gamma',title:'<script>inert</script>',rev:1,indexed:1,body:'Inert source.',updated:'2026-12-27'}];
const pending=[];window.fixture={notes,pending,calls:[],opened:[],copied:[],denied:[],semantic:true};
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.fixture.copied.push(value)}});
window.fixture.citation=(id='alpha',snippet='Synthetic passage')=>({id,title:notes.find(n=>n.id===id)?.title||id,score:1,snippet,passage:snippet,revision:1,anchor:'alpha',heading:'Heading',start_line:1,end_line:3,citation_id:id+'-citation',content_hash:'synthetic',model_version:'synthetic',retrieval:['lexical'],url:'/?note='+id});
const api=(path,options)=>{window.fixture.calls.push({path,method:options?.method||'GET'});
 if(path.startsWith('/search?'))return new Promise((resolve,reject)=>pending.push({path,resolve,reject}));
 if(path==='/notes')return Promise.resolve(window.fixture.notes);
 if(path==='/status')return Promise.resolve({total:3,indexed:3,jobs:[],embedding:'synthetic',revision:'isolated'});
 if(path==='/session')return Promise.resolve({csrf:'synthetic'});if(path==='/setup/status')return Promise.resolve({enabled:false});
 if(path==='/organization/settings')return Promise.resolve({enabled:false,rev:1});if(path==='/jev/settings')return Promise.resolve({enabled:false,rev:1,configured:false,sources:[]});
 if(path==='/graph')return Promise.resolve({nodes:window.fixture.notes.map(({id,title})=>({id,title})),edges:[{source:'alpha',target:'beta',kind:'wikilink'},{source:'alpha',target:'hidden',kind:'wikilink'}]});
 if(path.startsWith('/backlinks/'))return Promise.resolve([{id:'beta',title:'Beta [literal]',revision:2,kind:'wikilink',context:'Synthetic backlink'}]);
 if(path.endsWith('/annotations'))return Promise.resolve({manual:{rev:1,tags:[],categories:[],related:[],suppressions:{}},derived:null,related:[]});
 if(path==='/preview')return Promise.resolve({html:'<p>Synthetic preview</p>'});if(path==='/preview-blocks')return Promise.resolve({html:options.body.blocks.map(()=>'<p>Synthetic preview</p>')});
 if(path.startsWith('/notes/')){const id=path.slice(7);if(window.fixture.denied.includes(id))return Promise.reject(Object.assign(Error('Unavailable'),{status:404}));if(window.fixture.holdNote)return new Promise((resolve,reject)=>pending.push({path,resolve,reject}));return Promise.resolve(window.fixture.notes.find(n=>n.id===id));}
 return Promise.reject(Error('Unexpected fixture route '+path));};
function Fixture(){const[open,setOpen]=useState(true),[visible,setVisible]=useState(notes),[key,setKey]=useState(0);window.fixture.setVisible=setVisible;window.fixture.remount=()=>{setKey(x=>x+1);setOpen(true)};
 return <><button id="trigger" onClick={()=>setOpen(true)}>Open search</button><div id="underlying" style={{height:1800}}>Underlying content</div>
 <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="radix-overlay"/><Dialog.Content className="radix-content search" lang="ko"><Dialog.Title className="vh">Search</Dialog.Title><Dialog.Description className="vh">Synthetic search fixture</Dialog.Description>
 <CommandSearch key={key} api={api} notes={visible} onOpen={async(id,options)=>{if(window.fixture.denied.includes(id))throw Object.assign(Error('Unavailable'),{status:404});window.fixture.opened.push({id,options})}} onClose={()=>setOpen(false)} onAccessDenied={()=>window.fixture.accessDenied=true} onCopied={message=>window.fixture.message=message} searchIcon={<span/>} closeIcon={<span>×</span>}/>
 </Dialog.Content></Dialog.Portal></Dialog.Root><KnowledgeSection title="Outgoing" count={1}><button>Visible target</button></KnowledgeSection></>}
createRoot(document.getElementById('root')).render(location.pathname==='/workspace'?<Workspace createClient={()=>api}/>:<Fixture/>);
` }, bundle: true, write: false, outdir: "/bundle", entryNames: "editor", loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" } });
const assets = new Map(bundle.outputFiles.map(f => [f.path.split("/").at(-1), f.contents]));
assets.set("design-icons.js", readFileSync(new URL("../app/static/design-icons.js", import.meta.url)));
const server = createServer((request, response) => {
  const name = request.url.slice(1);
  if (!name || name === "workspace") { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end('<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/editor.css"><div id="root"></div><script src="/design-icons.js"></script><script src="/editor.js"></script>'); }
  else if (assets.has(name)) { response.setHeader("Content-Type", name.endsWith("css") ? "text/css" : "text/javascript"); response.end(assets.get(name)); }
  else response.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser, checks = 0;
const check = (name, value) => { assert.ok(value, name); checks++; console.log("PASS " + name); };
const luminance=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
const contrast=(a,b)=>{const x=luminance(a),y=luminance(b);return(Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.GRAPHSTEAD_CHROMIUM });
  const page = await browser.newPage(); page.setDefaultTimeout(10000);
  const failures=[];page.on('pageerror',e=>failures.push(e.message));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const input = page.locator('.q input'), options = page.locator('[role=option]');
  async function reset() { await page.goto(origin); await input.waitFor(); await input.focus(); }
  async function content(query='question') { await page.getByRole('button',{name:'Search content',exact:true}).click(); await input.fill(query); }
  async function submit() { await input.press('Enter'); await page.waitForFunction(()=>window.fixture.pending.length>0); }
  async function resolve(index=0,ids=['alpha']) { await page.evaluate(({index,ids})=>window.fixture.pending[index].resolve(ids.map(id=>window.fixture.citation(id))),{index,ids}); }
  await reset();
  check('combobox focuses and lists only visible pages',await input.evaluate(n=>n===document.activeElement)&&await options.count()===3);
  await input.fill('[literal]');check('quick filter treats punctuation literally',await options.count()===1&&await options.first().getAttribute('data-note-id')==='beta');
  await input.press('Enter');check('quick switch opens stable ID without search request',await page.evaluate(()=>window.fixture.opened[0].id==='beta'&&!window.fixture.calls.some(c=>c.path.startsWith('/search'))));
  await input.fill('');await input.press('End');check('unmodified End retains native input editing',await options.first().getAttribute('aria-selected')==='true');
  await input.press('Alt+End');check('Alt End selects last option',await options.last().getAttribute('aria-selected')==='true');
  await input.press('ArrowDown');check('ArrowDown wraps to first option',await options.first().getAttribute('aria-selected')==='true');
  await input.press('ArrowUp');check('ArrowUp wraps to last option',await options.last().getAttribute('aria-selected')==='true');
  await input.press('Alt+Home');check('Alt Home selects first option',await options.first().getAttribute('aria-selected')==='true');
  check('query user data has no language inference',await input.getAttribute('lang')==='ko');await input.fill('한국어');check('nonempty query language is neutral',await input.getAttribute('lang')==='');
  await input.evaluate(n=>{n.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));n.form.requestSubmit()});
  check('composition submit does not navigate',await page.evaluate(()=>window.fixture.opened.length===1));
  await input.evaluate(n=>n.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
  await input.press('Enter');check('normal Enter after composition navigates',await page.evaluate(()=>window.fixture.opened.length===2));
  await reset();await content();await submit();
  check('pending request exposes actual loading state',await page.locator('[role=listbox]').getAttribute('aria-busy')==='true'&&await page.getByRole('button',{name:'검색',exact:true}).isDisabled());
  await input.fill('new question');await resolve();
  await page.waitForFunction(()=>!document.querySelector('[role=option]'));
  check('query edit discards old in-flight results',await options.count()===0);
  await submit();await resolve(1,['beta']);await options.first().waitFor();
  check('new request produces current snippet and mode',await options.first().getAttribute('data-note-id')==='beta'&&await page.evaluate(()=>window.fixture.pending[1].path.includes('mode=hybrid')));
  await options.first().click();await page.locator('.cite').waitFor();check('preview revalidates current note',await page.evaluate(()=>window.fixture.calls.some(c=>c.path==='/notes/beta')));
  await page.getByRole('button',{name:'출처 링크 복사'}).click();await page.waitForFunction(()=>window.fixture.copied.length===1);
  check('copy uses validated UUID citation, never mutable title target',await page.evaluate(()=>window.fixture.copied[0].startsWith('[[id:beta#alpha|')));
  await page.getByRole('button',{name:'단어',exact:true}).click();check('mode change clears results and preview immediately',await options.count()===0&&await page.locator('.cite').count()===0);
  await submit();await page.getByRole('button',{name:'의미',exact:true}).click();await resolve(2,['alpha']);
  check('mode change discards in-flight results',await options.count()===0);
  await submit();await resolve(3,[]);await page.waitForFunction(()=>document.querySelector('.command-state')?.textContent!=='검색 중…');
  check('completed empty state differs from untouched search',await page.locator('.none').textContent().then(t=>t.includes('결과가 없습니다')));
  await submit();await page.evaluate(()=>window.fixture.pending[4].reject(Object.assign(Error('Access changed; retry request'),{status:409})));
  await page.getByRole('alert').waitFor();check('409 remains an explicit error with no automatic retry',await page.evaluate(()=>window.fixture.pending.length===5)&&await options.count()===0);
  await reset();await content();await submit();await resolve();await options.first().waitFor();
  await page.evaluate(()=>{window.fixture.denied=['alpha']});await options.first().click();await page.getByRole('alert').waitFor();
  check('revoked preview removes cached metadata',await options.count()===0&&await page.locator('.cite').count()===0);
  await reset();await content();await submit();await page.evaluate(()=>window.fixture.pending[0].reject(Object.assign(Error('Local semantic index unavailable'),{status:503})));
  await page.getByRole('alert').waitFor();check('semantic service error is explicit and never automatically retried',await page.getByRole('alert').textContent()==='Local semantic index unavailable'&&await page.evaluate(()=>window.fixture.pending.length===1));
  await reset();await content();await submit();await page.evaluate(()=>window.fixture.pending[0].reject(Object.assign(Error('Unavailable'),{status:403})));
  await page.waitForFunction(()=>window.fixture.accessDenied===true);check('search denial purges results and invokes context boundary',await options.count()===0&&await page.locator('.cite').count()===0);
  await reset();await content();await submit();await resolve();await options.first().waitFor();await options.first().click();await page.locator('.cite').waitFor();
  await page.evaluate(()=>window.fixture.denied=['alpha']);await page.getByRole('button',{name:'출처 링크 복사'}).click();await page.getByRole('alert').waitFor();
  check('copy rechecks permission and writes nothing after revocation',await page.evaluate(()=>window.fixture.copied.length===0)&&await options.count()===0&&await page.locator('.cite').count()===0);
  await reset();await page.evaluate(()=>window.fixture.denied=['alpha']);await input.fill('Alpha');await input.press('Enter');await page.getByRole('alert').waitFor();
  check('quick-switch denial removes stale title from options',await options.count()===0&&await page.evaluate(()=>window.fixture.opened.length===0));
  await reset();await content('old question');await submit();await input.fill('new question');await submit();await resolve(1,['beta']);await options.first().waitFor();await resolve(0,['alpha']);
  check('out-of-order search cannot overwrite newer results',await options.first().getAttribute('data-note-id')==='beta');
  await reset();await content();await submit();await resolve();await options.first().waitFor();
  await page.evaluate(()=>window.fixture.holdNote=true);await options.first().click();await page.waitForFunction(()=>window.fixture.pending.length===2);await input.fill('different');
  await page.evaluate(()=>window.fixture.pending[1].resolve(window.fixture.notes[0]));
  check('late preview cannot restore stale passage',await page.locator('.cite').count()===0);
  await reset();await content();await submit();await page.evaluate(()=>window.fixture.setVisible(window.fixture.notes.filter(n=>n.id!=='alpha')));await resolve();
  check('visible-note revocation invalidates pending search',await options.count()===0);
  await reset();await page.evaluate(()=>window.fixture.setVisible(window.fixture.notes.filter(n=>n.id!=='alpha')));await content();await submit();await resolve();await options.first().waitFor();
  check('authorized server search is not limited by bounded navigation list',await options.first().getAttribute('data-note-id')==='alpha');
  await reset();await content();await submit();await input.press('Escape');await page.locator('.search').waitFor({state:'hidden'});await page.locator('#trigger').click();await input.waitFor();await resolve();
  check('closed search cannot seed a later dialog',await page.getByRole('button',{name:'Quick switch',exact:true}).getAttribute('aria-pressed')==='true'&&await page.locator('.cite').count()===0);
  for (const width of [1440,390]) for (const theme of ['light','dark']) {
    await page.setViewportSize({width,height:width===390?844:900});await reset();await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
    await input.press('Alt+End');const bounds=await page.locator('.search').boundingBox();
    check(`${width} ${theme} dialog fits viewport`,bounds.x>=0&&bounds.x+bounds.width<=width+1&&bounds.y>=0&&bounds.y+bounds.height<=(width===390?844:900)+1);
    check(`${width} ${theme} selection never scrolls underlying page`,await page.evaluate(()=>scrollY===0));
    const target=page.getByRole('button',{name:'Quick switch',exact:true});
    await input.focus();await page.evaluate(()=>document.addEventListener('keydown',function capture(e){if(e.key==='Tab'){window.fixture.trustedTab=e.isTrusted;document.removeEventListener('keydown',capture,true)}},true));
    await page.keyboard.press('Tab');await page.keyboard.press('Tab');
    const focus=await target.evaluate(n=>({documentFocused:document.hasFocus(),trusted:window.fixture.trustedTab,active:n===document.activeElement,visible:n.matches(':focus-visible'),outline:getComputedStyle(n).outlineStyle,width:getComputedStyle(n).outlineWidth,color:getComputedStyle(n).outlineColor,background:getComputedStyle(n).backgroundColor}));
    check(`${width} ${theme} actual focused-document Tab has a visible outline`,focus.documentFocused&&focus.trusted&&focus.active&&focus.visible&&focus.outline!=='none'&&parseFloat(focus.width)>=2);
    check(`${width} ${theme} focus outline contrast is at least3:1`,contrast(focus.color,focus.background)>=3);
    const control=await page.addStyleTag({content:'.command-search button:focus-visible{outline:none!important}'});
    check(`${width} ${theme} negative control detects a missing outline`,await target.evaluate(n=>getComputedStyle(n).outlineStyle==='none'));
    await control.evaluate(n=>n.remove());check(`${width} ${theme} removing negative control restores outline`,await target.evaluate(n=>getComputedStyle(n).outlineStyle!=='none'));
    mkdirSync('test-results/m3-search/isolated',{recursive:true});await page.screenshot({path:`test-results/m3-search/isolated/${width}-${theme}-quick.png`});
    await content();await submit();await page.evaluate(()=>window.fixture.pending[0].resolve([{...window.fixture.citation(),passage:'A synthetic coastal observatory passage with a telescope and accessible citation controls. '.repeat(8)}]));await options.first().waitFor();await options.first().click();await page.locator('.cite').waitFor();
    const copy=page.getByRole('button',{name:'출처 링크 복사'});
    for(let step=0;step<12&&!await copy.evaluate(n=>n===document.activeElement);step++)await page.keyboard.press('Tab');
    check(`${width} ${theme} keyboard reaches citation copy through the normal scroll container`,await copy.evaluate(n=>n===document.activeElement));
    const copyBounds=await copy.evaluate(n=>{const b=n.getBoundingClientRect(),s=n.closest('.cite').getBoundingClientRect();return b.top>=Math.max(0,s.top)&&b.bottom<=Math.min(innerHeight,s.bottom)+1&&b.left>=0&&b.right<=innerWidth+1});
    check(`${width} ${theme} focused citation action fits its visible clipping rectangle`,copyBounds);
    await page.keyboard.press('Enter');await page.waitForFunction(()=>window.fixture.copied.length===1);
    check(`${width} ${theme} keyboard copy remains permission-validated`,await page.evaluate(()=>window.fixture.calls.filter(c=>c.path==='/notes/alpha').length>=2));
    await page.screenshot({path:`test-results/m3-search/isolated/${width}-${theme}-content.png`});
  }
  await page.goto(origin+'/workspace');await page.locator('#app').waitFor();
  await page.keyboard.press('Control+k');await input.waitFor();check('actual workspace CtrlK opens focused command search',await input.evaluate(n=>n===document.activeElement));
  await input.fill('Alpha');await input.press('Enter');await page.locator('#blocks').waitFor();
  await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  const inspector=page.locator('.sheet .ctx');await inspector.waitFor();
  check('outgoing inspector omits graph endpoints absent from visible nodes',await inspector.locator('[data-note-id=beta]').count()>=1&&await inspector.locator('[data-note-id=hidden]').count()===0);
  const disclosure=inspector.locator('summary').filter({hasText:'나간 링크'});await disclosure.focus();await disclosure.press('Enter');check('native outgoing disclosure collapses by keyboard',await disclosure.evaluate(n=>!n.parentElement.open));await disclosure.press('Space');check('native disclosure expands by keyboard',await disclosure.evaluate(n=>n.parentElement.open));
  await inspector.locator('.tabs [role=tab]').last().click();await inspector.locator('.toc button').last().click();await page.locator('.source-live textarea').waitFor();
  await page.waitForFunction(()=>document.querySelector('.source-live textarea')===document.activeElement);
  check('TOC maps canonical CRLF offsets to the textarea selection',await page.locator('.source-live textarea').evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd)==='## Later'));
  await page.setViewportSize({width:1440,height:900});await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  await page.locator('#context .toc button').last().click();await page.waitForFunction(()=>document.querySelector('.source-live textarea')===document.activeElement);
  check('desktop TOC focuses source before any later action',await page.locator('.source-live textarea').evaluate(n=>n.value.slice(n.selectionStart,n.selectionEnd)==='## Later'));
  await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  check('later close-inspector action legitimately moves focus to its trigger',await page.getByRole('button',{name:'Toggle knowledge inspector'}).evaluate(n=>n===document.activeElement));
  await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  await page.locator('#context .toc button').last().waitFor();
  await page.evaluate(()=>{const original=requestAnimationFrame;window.fixture.restoreFrame=()=>window.requestAnimationFrame=original;window.requestAnimationFrame=callback=>{if(callback.name==='focusTocSelection'){window.fixture.pendingTocFrame=callback;return 123;}return original(callback);}});
  await page.locator('#context .toc button').last().click();await page.waitForFunction(()=>!!window.fixture.pendingTocFrame);
  await page.keyboard.press('Control+k');await input.waitFor();await page.evaluate(()=>{window.fixture.pendingTocFrame();window.fixture.restoreFrame();});
  check('pending desktop TOC frame cannot override a newer dialog focus',await input.evaluate(n=>n===document.activeElement));
  await page.keyboard.press('Escape');await page.locator('.search').waitFor({state:'hidden'});await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  await page.evaluate(()=>{const original=requestAnimationFrame;window.fixture.restoreFrame=()=>window.requestAnimationFrame=original;window.requestAnimationFrame=callback=>{if(callback.name==='focusTocSelection'){window.fixture.pendingTocFrame=callback;return 123;}return original(callback);}});
  await page.locator('#context .toc button').last().click();
  await page.locator('.source-live textarea').fill('User selected caret stays here. '.repeat(4));await page.locator('.source-live textarea').press('Home');
  const userCaret=await page.locator('.source-live textarea').evaluate(n=>({start:n.selectionStart,end:n.selectionEnd,value:n.value}));
  await page.evaluate(()=>{window.fixture.pendingTocFrame();window.fixture.restoreFrame();});
  check('pending TOC frame preserves a newer source edit and caret',await page.locator('.source-live textarea').evaluate((n,expected)=>n.selectionStart===expected.start&&n.selectionEnd===expected.end&&n.value===expected.value,userCaret));
  await page.getByRole('button',{name:'Toggle knowledge inspector'}).click();
  await page.locator('.source-live textarea').fill('Unsaved 한국어 Café');await page.evaluate(()=>{window.confirm=()=>false});
  await page.keyboard.press('Meta+k');await input.waitFor();await input.fill('Beta');await input.press('Enter');
  check('actual quick switch preserves dirty-note cancellation',await page.locator('.source-live textarea').inputValue()==='Unsaved 한국어 Café'&&await page.locator('.search').isVisible());
  await input.evaluate(n=>{n.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));n.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true,cancelable:true}));});
  check('composition Escape does not dismiss actual workspace dialog',await page.locator('.search').isVisible());
  await input.evaluate(n=>n.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
  await page.keyboard.press('Escape');await page.locator('.search').waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.querySelector('.source-live textarea')===document.activeElement);
  check('Escape returns focus into the prior editor',await page.locator('.source-live textarea').evaluate(n=>n===document.activeElement));
  check('no script errors',failures.length===0);writeFileSync('test-results/m3-search/isolated/report.json',JSON.stringify({testedHead:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),checks,passed:true,api:'injected; not real persistence',ime:'composition-event simulation; not OS IME',failures},null,2));console.log(`Command search regressions: ${checks} passed`);
} finally { if(browser)await browser.close();await new Promise(resolve=>server.close(resolve)); }
