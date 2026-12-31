/** Isolated command-search filter chip UI tests. Injected APIs are not persistence proof. */
import assert from "node:assert/strict";
import { isSavedSearch, isSavedSearchList } from "../frontend/contracts/wiki.ts";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE || "playwright");
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../frontend/", import.meta.url)),
    loader: "tsx",
    contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import * as Dialog from '@radix-ui/react-dialog';
import {CommandSearch} from './presentation/command-search';

const notes=[
  {id:'folder',title:'Project Folder',rev:1,indexed:1,updated:'2026-12-15',parent_id:null,body:'folder',workspace_id:'fixture-workspace',notebook:'문서'},
  {id:'alpha',title:'Alpha Café 한국어',rev:1,indexed:1,updated:'2026-12-10',parent_id:null,body:'alpha',workspace_id:'fixture-workspace',notebook:'문서'},
  {id:'beta',title:'Beta [literal]',rev:2,indexed:2,updated:'2026-12-20',parent_id:'folder',body:'beta',workspace_id:'fixture-workspace',notebook:'문서'},
  {id:'gamma',title:'<script>inert</script>',rev:1,indexed:1,updated:'2026-12-30',parent_id:'folder',body:'gamma',workspace_id:'fixture-workspace',notebook:'문서'}
];
const pending=[];window.fixture={notes,pending,calls:[],opened:[],copied:[],denied:[],contextKey:'workspace:fixture:alpha:0',language:'ko',savedByContext:{},savedOverrides:[],savedPending:[],savedSeq:0,savedClock:0};
const clone=value=>JSON.parse(JSON.stringify(value));
window.fixture.savedList=()=>{const key=window.fixture.contextKey;if(!window.fixture.savedByContext[key])window.fixture.savedByContext[key]=[];return window.fixture.savedByContext[key];};
window.fixture.bumpSaved=id=>{const item=window.fixture.savedList().find(x=>x.id===id);if(item){item.version+=1;item.name='Server changed '+item.version;}};
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.fixture.copied.push(value)}});
window.fixture.citation=(id='alpha',snippet='Synthetic passage for 토끼 filter result')=>({id,title:notes.find(n=>n.id===id)?.title||id,score:1,snippet,passage:snippet,revision:1,anchor:'alpha',heading:'Heading',start_line:1,end_line:3,citation_id:id+'-citation',content_hash:'synthetic',model_version:'synthetic',retrieval:['lexical'],url:'/?note='+id});
window.fixture.resolve=(index,ids=['alpha'])=>pending[index].resolve(ids.map(id=>window.fixture.citation(id)));
window.fixture.reject=(index,status=400,message='Invalid search filter')=>pending[index].reject(Object.assign(new Error(message),{status}));
const savedApi=(path,options,method)=>{
 const override=window.fixture.savedOverrides.find(item=>!item.used&&item.method===method&&(!item.path||item.path===path));
 if(override){override.used=true;
  if(override.mode==='pending')return new Promise((resolve,reject)=>window.fixture.savedPending.push({path,method,resolve,reject}));
  if(override.mode==='reject')return Promise.reject(Object.assign(new Error(override.message||'Saved search failed'),{status:override.status||409,code:override.code}));
  if(override.mode==='raw')return Promise.resolve(clone(override.payload));
  if(override.mode==='throw')return Promise.reject(override.error);
 }
 const list=window.fixture.savedList();
 const stamp=()=>{window.fixture.savedClock+=1;return '2026-12-31T10:'+String(window.fixture.savedClock).padStart(2,'0')+':00.000000Z';};
 if(method==='GET'&&path==='/saved-searches')return Promise.resolve(clone(list));
 if(method==='POST'&&path==='/saved-searches'){
  const body=options?.body||{};
  const item={id:'saved-'+(++window.fixture.savedSeq),name:body.name,query_text:body.query_text,mode:body.mode,filters:clone(body.filters||{}),version:1,created_at:stamp(),updated_at:''};
  item.updated_at=item.created_at;list.unshift(item);return Promise.resolve(clone(item));
 }
 if(method==='PATCH'&&path.startsWith('/saved-searches/')){
  const id=path.slice('/saved-searches/'.length);const index=list.findIndex(x=>x.id===id);
  if(index<0)return Promise.reject(Object.assign(new Error('Saved search not found'),{status:404}));
  const body=options?.body||{};const item=list[index];
  if(body.expected_version!==item.version)return Promise.reject(Object.assign(new Error('Saved search changed'),{status:409}));
  for(const key of ['name','query_text','mode'])if(key in body)item[key]=body[key];
  if('filters' in body)item.filters=clone(body.filters||{});
  item.version+=1;item.updated_at=stamp();return Promise.resolve(clone(item));
 }
 if(method==='DELETE'&&path.startsWith('/saved-searches/')){
  const id=path.slice('/saved-searches/'.length);const index=list.findIndex(x=>x.id===id);
  if(index<0)return Promise.reject(Object.assign(new Error('Saved search not found'),{status:404}));
  list.splice(index,1);return Promise.resolve({id,deleted:true});
 }
 return null;
};
const api=(path,options)=>{const method=options?.method||'GET';const call={path,method};
 if(path.startsWith('/saved-searches')&&options?.body!==undefined)call.body=clone(options.body);
 window.fixture.calls.push(call);
 if(path.startsWith('/saved-searches')){const result=savedApi(path,options,method);if(result)return result;}
 if(path.startsWith('/search?'))return new Promise((resolve,reject)=>pending.push({path,resolve,reject}));
 if(path.startsWith('/notes/')){const id=path.slice(7);if(window.fixture.denied.includes(id))return Promise.reject(Object.assign(Error('Unavailable'),{status:404}));return Promise.resolve(notes.find(n=>n.id===id));}
 return Promise.reject(Error('Unexpected fixture route '+path));};
function Fixture(){const[open,setOpen]=useState(true),[key,setKey]=useState(0),[language,setLanguage]=useState('ko'),[rag,setRag]=useState(false),[,setTick]=useState(0);
 window.fixture.refresh=()=>setTick(x=>x+1);
 window.fixture.setContext=(contextKey,saved=[])=>{window.fixture.contextKey=contextKey;window.fixture.savedByContext[contextKey]=clone(saved);setTick(x=>x+1);};
 window.fixture.remount=(options={})=>{setLanguage(options.language||'ko');window.fixture.language=options.language||'ko';setRag(Boolean(options.rag));setKey(x=>x+1);setOpen(true);};
 return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="radix-overlay"/><Dialog.Content className="radix-content search" lang={language}><Dialog.Title className="vh">Search</Dialog.Title><Dialog.Description className="vh">Synthetic filter fixture</Dialog.Description>
 <CommandSearch key={key} api={api} notes={notes} language={language} enableRagCopy={rag} getContextKey={()=>window.fixture.contextKey} revalidateContext={async()=>{window.fixture.contextChecks=(window.fixture.contextChecks||0)+1;return !window.fixture.contextDenied}} onOpen={async(id,options)=>{window.fixture.opened.push({id,options})}} onClose={()=>setOpen(false)} onAccessDenied={()=>window.fixture.accessDenied=true} onCopied={message=>window.fixture.message=message} searchIcon={<span/>} closeIcon={<span>×</span>}/>
 </Dialog.Content></Dialog.Portal></Dialog.Root>;}
createRoot(document.getElementById('root')).render(<Fixture/>);
`,
  },
  bundle: true,
  write: false,
  outdir: "/bundle",
  entryNames: "editor",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
});
const assets = new Map(bundle.outputFiles.map((f) => [f.path.split("/").at(-1), f.contents]));
for (const name of ["tokens.css", "components.css", "workspace.css", "integration.css", "workspace-shell.css"]) {
  assets.set(name, readFileSync(new URL("../app/static/" + name, import.meta.url)));
}
for (const name of ["vendor/theorvane/src/styles.css", "vendor/theorvane/tokens/tokens.css", "vendor/theorvane/themes/theorvane.css"]) {
  assets.set(name, readFileSync(new URL("../app/static/" + name, import.meta.url)));
}
const server = createServer((request, response) => {
  const name = new URL(request.url, "http://127.0.0.1").pathname.slice(1);
  if (!name) {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/components.css"><link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/integration.css"><link rel="stylesheet" href="/workspace-shell.css"><div id="root"></div><script src="/editor.js"></script>',
    );
  } else if (assets.has(name)) {
    response.setHeader("Content-Type", name.endsWith("css") ? "text/css" : "text/javascript");
    response.end(assets.get(name));
  } else if (name === "favicon.ico") response.writeHead(204).end();
  else response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const output = "test-results/command-search-filters/isolated";
let browser;
let checks = 0;
const check = (name, value) => {
  assert.ok(value, name);
  checks++;
  console.log("PASS " + name);
};
const copy = {
  ko: {
    content: "본문 검색",
    source: "출처",
    folder: "폴더",
    collection: "컬렉션",
    addFilter: "필터 추가",
    filterError:
      "검색 필터가 올바르지 않거나 더 이상 사용할 수 없습니다. 필터를 수정하거나 지우세요.",
    stale: "검색 결과나 접근 권한이 변경되었습니다. 다시 검색하세요.",
    removeSource: "필터 지우기: 출처",
    saved: "비공개 저장 검색",
    saveSearch: "검색 저장",
    savedNameLabel: "저장 검색 이름",
    savedNameRequired: "저장 검색 이름을 입력하세요.",
    savedEmpty: "저장된 검색이 없습니다.",
    savedInvalid: "저장 검색을 저장하지 못했습니다. 이름, 검색어, 필터를 확인하세요.",
    savedStale:
      "저장 검색이 다른 곳에서 변경되었습니다. 편집 내용을 유지했습니다. 목록을 새로고침한 뒤 다시 시도하세요.",
    savedLimit: "저장 검색 한도(50개)에 도달했습니다.",
    savedUnreadable: "저장 검색 응답을 읽을 수 없습니다. 목록을 다시 불러오세요.",
    savedNotFound: "저장 검색을 찾을 수 없거나 더 이상 사용할 수 없습니다.",
    savedLoadError: "저장 검색을 불러오지 못했습니다.",
    reopenSaved: "저장 검색 열기",
    renameSaved: "이름 변경",
    updateSaved: "기준 업데이트",
    deleteSaved: "삭제",
    save: "저장",
    cancel: "취소",
  },
  en: {
    content: "Search content",
    source: "Source",
    folder: "Folder",
    collection: "Collection",
    addFilter: "Add filter",
    filterError:
      "Search filter is invalid or no longer available. Adjust or remove the filter.",
    stale: "Results or access changed. Search again.",
    removeSource: "Remove filter: Source",
    saved: "Private saved searches",
    saveSearch: "Save search",
    savedNameLabel: "Saved search name",
    savedNameRequired: "Enter a name for the saved search.",
    savedEmpty: "No saved searches yet.",
    savedInvalid: "Could not save the search. Check the name, query and filters.",
    savedStale:
      "This saved search changed elsewhere. Your edits are preserved; refresh the list and try again.",
    savedLimit: "Saved search limit reached (50).",
    savedUnreadable: "Saved search response could not be read. Reload the list.",
    savedNotFound: "Saved search was not found or is no longer available.",
    savedLoadError: "Could not load saved searches.",
    reopenSaved: "Open saved search",
    renameSaved: "Rename",
    updateSaved: "Update",
    deleteSaved: "Delete",
    save: "Save",
    cancel: "Cancel",
  },
};
try {
  mkdirSync(output, { recursive: true });
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.GRAPHSTEAD_CHROMIUM || undefined,
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(message.text());
  });
  const input = page.locator(".q input");
  const options = page.locator("[role=option]");
  const addFilter = page.locator(".command-add-filter");
  const searchButton = page.locator(".opts > button.btn.line").first();
  const emoji = "😀";
  const validatorRow = (overrides = {}) => ({
    id: "saved-validator",
    name: "Validator",
    query_text: "토끼",
    mode: "keyword",
    filters: {},
    version: 1,
    created_at: "2026-12-31T10:00:00.000000Z",
    updated_at: "2026-12-31T10:00:00.000000Z",
    ...overrides,
  });
  check(
    "saved validator accepts mixed list with 251-emoji query and 100-emoji name",
    isSavedSearchList([
      validatorRow(),
      validatorRow({
        id: "saved-validator-emoji",
        name: emoji.repeat(100),
        query_text: emoji.repeat(251),
      }),
    ]),
  );
  check(
    "saved validator accepts exact 500 code-point query and rejects 501",
    isSavedSearch(validatorRow({ query_text: emoji.repeat(500) })) &&
      !isSavedSearch(validatorRow({ query_text: emoji.repeat(501) })),
  );
  check(
    "saved validator accepts exact 100 code-point name and rejects 101",
    isSavedSearch(validatorRow({ name: emoji.repeat(100) })) &&
      !isSavedSearch(validatorRow({ name: emoji.repeat(101) })),
  );
  async function reset(language = "ko", rag = false) {
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.fixture?.remount === "function");
    await page.evaluate(({ language, rag }) => window.fixture.remount({ language, rag }), {
      language,
      rag,
    });
    await page.waitForFunction(
      (language) => document.querySelector(".command-search") && document.querySelector(".q input"),
      language,
    );
  }
  async function content() {
    await page.locator(".command-scope button").nth(1).click();
  }
  async function add(key) {
    await addFilter.selectOption(key);
    await page.locator(`.command-chip[data-filter="${key}"]`).waitFor();
  }
  async function submit(count) {
    await searchButton.click();
    await page.waitForFunction((n) => window.fixture.pending.length === n, count);
  }
  async function noOverflow(width) {
    return page.evaluate((width) => {
      const dialog = document.querySelector(".search").getBoundingClientRect();
      const bar = document.querySelector(".command-filters");
      const barBounds = bar.getBoundingClientRect();
      const controls = [...document.querySelectorAll(".command-chip input, .command-chip select, .command-chip-remove, .command-add-filter")]
        .map((node) => node.getBoundingClientRect());
      const saved = document.querySelector(".command-saved");
      const savedBounds = saved?.getBoundingClientRect();
      const savedControls = [...document.querySelectorAll(".command-saved input, .command-saved button, .command-saved-item")]
        .map((node) => node.getBoundingClientRect());
      return {
        dialog: dialog.left >= 0 && dialog.right <= width + 1 && dialog.top >= 0 && dialog.bottom <= innerHeight + 1,
        page: document.documentElement.scrollWidth <= width + 1 && scrollY === 0,
        bar: bar.scrollWidth <= bar.clientWidth + 1 && barBounds.height > 0,
        controls: controls.every((rect) => rect.left >= 0 && rect.right <= width + 1 && rect.width > 0 && rect.height > 0),
        chips: [...document.querySelectorAll(".command-chip")].every((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= width + 1 && rect.top >= 0;
        }),
        saved: !saved || (
          savedBounds.left >= 0 && savedBounds.right <= width + 1 && saved.scrollWidth <= saved.clientWidth + 1 &&
          savedControls.every((rect) => rect.left >= 0 && rect.right <= width + 1 && rect.width > 0 && rect.height > 0)
        ),
      };
    }, width);
  }

  // Add, edit, search, preview, copy, RAG re-fetch, and remove filter chips.
  await reset("ko", true);
  await content();
  await page.evaluate(() => localStorage.clear());
  await add("updated");
  await add("source");
  await add("folder");
  await add("collection");
  check("all four typed filter chips can be added", (await page.locator(".command-chip").count()) === 4);
  check("add filter control disables when all chips are active", await addFilter.isDisabled());
  await page.locator('[data-filter="updated"] input').nth(0).fill("2026-12-01");
  await page.locator('[data-filter="updated"] input').nth(1).fill("2026-12-31");
  await page.locator('[data-filter="source"] input').fill("local-wiki");
  await page.locator('[data-filter="folder"] select').selectOption("folder");
  await page.locator('[data-filter="collection"] input').fill("11111111-1111-4111-8111-111111111111");
  check("folder chip lists visible folder notes", (await page.locator('[data-filter="folder"] option').count()) === 2);
  await input.fill("토");
  await submit(1);
  const fullPath = await page.evaluate(() => new URL(window.fixture.pending[0].path, "https://x.invalid"));
  check(
    "short Korean query and all typed filters are sent in the search path",
    fullPath.searchParams.get("q") === "토" &&
      fullPath.searchParams.get("updated_after") === "2026-12-01" &&
      fullPath.searchParams.get("updated_before") === "2026-12-31" &&
      fullPath.searchParams.get("source") === "local-wiki" &&
      fullPath.searchParams.get("parent_id") === "folder" &&
      fullPath.searchParams.get("collection_id") === "11111111-1111-4111-8111-111111111111",
  );
  await page.evaluate(() => window.fixture.resolve(0));
  await options.first().waitFor();
  check("filtered result keeps snippet preview and passage", (await options.first().textContent()).includes("Synthetic passage"));
  await options.first().click();
  await page.locator(".cite").waitFor();
  await page.getByRole("button", { name: "출처 링크 복사" }).click();
  await page.waitForFunction(() => window.fixture.copied.length === 1);
  check(
    "citation copy and passage preview remain intact with filters",
    await page.evaluate(() => window.fixture.copied[0].startsWith("[[id:alpha#")),
  );
  await page.locator(".command-rag-copy").click();
  await page.waitForFunction(() => window.fixture.pending.length === 2);
  const ragPath = await page.evaluate(() => new URL(window.fixture.pending[1].path, "https://x.invalid"));
  check(
    "RAG context revalidation re-sends the active filters",
    ragPath.searchParams.get("source") === "local-wiki" &&
      ragPath.searchParams.get("parent_id") === "folder" &&
      ragPath.searchParams.get("collection_id") === "11111111-1111-4111-8111-111111111111",
  );
  await page.evaluate(() => window.fixture.resolve(1));
  await page.waitForFunction(() => window.fixture.copied.length === 2);
  check("RAG copy succeeds and preserves chip state", (await page.locator(".command-chip").count()) === 4);
  await page.locator('[data-filter="source"] .command-chip-remove').click();
  check("removed chip disappears and clears its value", (await page.locator('[data-filter="source"]').count()) === 0 && (await options.count()) === 0);
  await add("source");
  check("re-added chip starts with an empty editable input", (await page.locator('[data-filter="source"] input').inputValue()) === "");
  await page.locator('[data-filter="source"] .command-chip-remove').click();
  await page.locator('[data-filter="updated"] .command-chip-remove').click();
  await add("updated");
  check(
    "removing a date chip clears both bounds",
    (await page.locator('[data-filter="updated"] input').nth(0).inputValue()) === "" &&
      (await page.locator('[data-filter="updated"] input').nth(1).inputValue()) === "",
  );
  check("filter state is never persisted to browser storage", await page.evaluate(() => localStorage.length === 0));

  // Backend filter rejection stays visible, localized, and keeps the chip/value.
  for (const language of ["ko", "en"]) {
    await reset(language);
    await content();
    await add("collection");
    await page.locator('[data-filter="collection"] input').fill("not-a-uuid");
    await input.fill("토끼");
    await submit(1);
    await page.evaluate(() => window.fixture.reject(0, 400, "Invalid search filter"));
    const alert = page.getByRole("alert");
    await alert.waitFor();
    check(`${language} invalid filter shows localized sanitized error`, (await alert.textContent()) === copy[language].filterError);
    check(`${language} rejected filter chip and value are preserved`, (await page.locator(".command-chip").count()) === 1 && (await page.locator('[data-filter="collection"] input').inputValue()) === "not-a-uuid");
    check(`${language} rejected filter never widens to stale results`, (await options.count()) === 0);
    await page.locator('[data-filter="collection"] input').fill("11111111-1111-4111-8111-111111111111");
    await submit(2);
    await page.evaluate(() => window.fixture.resolve(1, ["beta"]));
    await options.first().waitFor();
    check(`${language} editing the chip recovers search without dropping it`, (await options.first().getAttribute("data-note-id")) === "beta");
  }

  // Out-of-order responses after chip edits cannot overwrite newer filtered results.
  await reset("en");
  await content();
  await add("source");
  await page.locator('[data-filter="source"] input').fill("local-wiki");
  await input.fill("토끼");
  await submit(1);
  await page.locator('[data-filter="source"] input').fill("workspace:source-b");
  check("chip edit clears stale in-flight results state", (await options.count()) === 0);
  await submit(2);
  await page.evaluate(() => window.fixture.resolve(1, ["beta"]));
  await options.first().waitFor();
  check("newer filtered request renders beta", (await options.first().getAttribute("data-note-id")) === "beta");
  await page.evaluate(() => window.fixture.resolve(0, ["alpha"]));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  check("older out-of-order response cannot overwrite newer filtered results", (await options.count()) === 1 && (await options.first().getAttribute("data-note-id")) === "beta");

  // Context switch invalidates an in-flight filtered response.
  await reset("en");
  await content();
  await add("source");
  await page.locator('[data-filter="source"] input').fill("local-wiki");
  await input.fill("토");
  await submit(1);
  await page.evaluate(() => { window.fixture.contextKey = "workspace:other:beta:1"; });
  await page.evaluate(() => window.fixture.resolve(0, ["alpha"]));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  check("context switch discards pending filtered response", (await options.count()) === 0);

  // RAG redaction failures clear stale filtered options, retain chips, and let Enter retry.
  for (const language of ["ko", "en"]) {
    for (const [status, expectedAlert] of [
      [400, copy[language].filterError],
      [409, copy[language].stale],
    ]) {
      const label = `${language} RAG ${status}`;
      await reset(language, true);
      await content();
      await add("source");
      await page.locator('[data-filter="source"] input').fill("local-wiki");
      await input.fill("토끼");
      await submit(1);
      await page.evaluate(() => window.fixture.resolve(0, ["alpha"]));
      await options.first().waitFor();
      await page.locator(".command-rag-copy").click();
      await page.waitForFunction(() => window.fixture.pending.length === 2);
      await page.evaluate((status) => window.fixture.reject(1, status, "Synthetic RAG rejection"), status);
      const alert = page.getByRole("alert");
      await alert.waitFor();
      check(`${label} shows localized alert`, (await alert.textContent()) === expectedAlert);
      check(`${label} clears stale option and preview`, (await options.count()) === 0 && (await page.locator(".cite").count()) === 0);
      check(
        `${label} keeps chip and value`,
        (await page.locator(".command-chip").count()) === 1 &&
          (await page.locator('[data-filter="source"] input').inputValue()) === "local-wiki",
      );
      await input.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.fixture.pending.length === 3);
      const retryPath = await page.evaluate(() => new URL(window.fixture.pending[2].path, "https://x.invalid"));
      check(
        `${label} Enter retries filtered search`,
        retryPath.searchParams.get("q") === "토끼" &&
          retryPath.searchParams.get("source") === "local-wiki",
      );
      await page.evaluate(() => window.fixture.resolve(2, ["alpha"]));
      await options.first().waitFor();
      check(`${label} retry recovers options`, (await options.first().getAttribute("data-note-id")) === "alpha");
    }
  }

  // PR 2: persistent private saved searches (save, reopen, edit, rename, 409, delete).
  async function pendingCount() {
    return page.evaluate(() => window.fixture.pending.length);
  }
  async function waitFrames() {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  const savedItems = page.locator(".command-saved-item");
  const savedCreateInput = page.locator(".command-saved-create input");
  const savedCreateButton = page.locator(".command-saved-create button");
  const savedError = page.locator(".command-saved-error");
  await reset("ko");
  await content();
  check(
    "saved searches start empty with localized title",
    (await page.locator(".command-saved-empty").textContent()) === copy.ko.savedEmpty &&
      (await page.locator(".command-saved-title").textContent()) === copy.ko.saved,
  );
  await input.fill("토끼");
  await add("source");
  await page.locator('[data-filter="source"] input').fill("local-wiki");
  await page.locator(".seg button").nth(1).click();
  await savedCreateInput.fill("내 비공개 검색");
  await savedCreateButton.click();
  await savedItems.first().waitFor();
  const savedCreateCall = await page.evaluate(() => window.fixture.calls.find((call) => call.method === "POST" && call.path === "/saved-searches"));
  check(
    "saving posts criteria only for the current query, mode and typed filter chips",
    savedCreateCall?.body?.name === "내 비공개 검색" &&
      savedCreateCall?.body?.query_text === "토끼" &&
      savedCreateCall?.body?.mode === "keyword" &&
      savedCreateCall?.body?.filters?.source === "local-wiki" &&
      Object.keys(savedCreateCall?.body?.filters || {}).length === 1,
  );
  check(
    "saved search is listed privately and never written to browser storage",
    (await savedItems.count()) === 1 &&
      (await page.locator(".command-saved-open b").textContent()) === "내 비공개 검색" &&
      (await page.evaluate(() => localStorage.length)) === 0,
  );
  // Change query/mode/chips, then reopen to restore all criteria and run.
  await input.fill("다른 질문");
  await page.locator(".seg button").nth(0).click();
  await page.locator('[data-filter="source"] .command-chip-remove').click();
  const reopenBefore = await pendingCount();
  await page.locator(".command-saved-open").click();
  await page.waitForFunction((n) => window.fixture.pending.length === n, reopenBefore + 1);
  await page.waitForFunction(() => document.querySelector(".q input")?.value === "토끼");
  const reopenPath = await page.evaluate((index) => new URL(window.fixture.pending[index].path, "https://x.invalid"), reopenBefore);
  check(
    "reopening restores query, mode and filter chips before running",
    (await page.locator(".q input").inputValue()) === "토끼" &&
      (await page.locator(".seg button").nth(1).getAttribute("aria-pressed")) === "true" &&
      (await page.locator('[data-filter="source"] input').inputValue()) === "local-wiki" &&
      (await page.locator(".command-chip").count()) === 1 &&
      reopenPath.searchParams.get("q") === "토끼" &&
      reopenPath.searchParams.get("mode") === "keyword" &&
      reopenPath.searchParams.get("source") === "local-wiki",
  );
  await page.evaluate((index) => window.fixture.resolve(index, ["alpha"]), reopenBefore);
  await options.first().waitFor();
  // Edit a filter chip after running; stale options clear and the new criteria run.
  await page.locator('[data-filter="source"] input').fill("workspace:source-b");
  check("editing a reopened chip clears stale filtered options", (await options.count()) === 0);
  const chipSearchBefore = await pendingCount();
  await searchButton.click();
  await page.waitForFunction((n) => window.fixture.pending.length === n, chipSearchBefore + 1);
  const chipSearchPath = await page.evaluate((index) => new URL(window.fixture.pending[index].path, "https://x.invalid"), chipSearchBefore);
  check(
    "edited chip is used for the next search without dropping siblings",
    chipSearchPath.searchParams.get("q") === "토끼" &&
      chipSearchPath.searchParams.get("source") === "workspace:source-b",
  );
  await page.evaluate((index) => window.fixture.resolve(index, ["beta"]), chipSearchBefore);
  await options.first().waitFor();
  // Update saved criteria from the edited current query/mode/chips.
  await page.locator(".command-saved-update").click();
  await page.waitForFunction(() => window.fixture.savedList()[0]?.version === 2);
  const updateCall = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "PATCH" && call.path.startsWith("/saved-searches/")).at(-1));
  check(
    "updating saved criteria sends optimistic version and current typed values",
    updateCall?.body?.expected_version === 1 &&
      updateCall?.body?.query_text === "토끼" &&
      updateCall?.body?.mode === "keyword" &&
      updateCall?.body?.filters?.source === "workspace:source-b" &&
      !("name" in (updateCall?.body || {})),
  );
  check(
    "updated criteria keep private name and local-only storage",
    (await page.locator(".command-saved-open b").textContent()) === "내 비공개 검색" &&
      (await page.evaluate(() => localStorage.length)) === 0,
  );
  // Rename saved search inline.
  await page.locator(".command-saved-rename-btn").click();
  await page.locator(".command-saved-rename input").waitFor();
  check("rename starts with current saved name", (await page.locator(".command-saved-rename input").inputValue()) === "내 비공개 검색");
  await page.locator(".command-saved-rename input").fill("새 비공개 이름");
  await page.locator(".command-saved-rename button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector(".command-saved-open b")?.textContent === "새 비공개 이름");
  await page.waitForFunction(() => window.fixture.savedList()[0]?.version === 3);
  check("rename persists and clears inline editor", (await page.locator(".command-saved-rename").count()) === 0 && (await savedError.count()) === 0);
  // Stale version 409 preserves typed rename edits and does not fake success/retry.
  const savedId = await page.evaluate(() => window.fixture.savedList()[0].id);
  await page.evaluate((id) => window.fixture.bumpSaved(id), savedId);
  const patchCountBeforeConflict = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "PATCH" && call.path.startsWith("/saved-searches/")).length);
  await page.locator(".command-saved-rename-btn").click();
  await page.locator(".command-saved-rename input").fill("보존할 이름 편집");
  await page.locator(".command-saved-rename button[type=submit]").click();
  await savedError.waitFor();
  await waitFrames();
  check(
    "409 rename keeps typed edits and shows localized stale error",
    (await savedError.textContent()) === copy.ko.savedStale &&
      (await page.locator(".command-saved-rename input").inputValue()) === "보존할 이름 편집" &&
      (await page.locator(".command-saved-open").count()) === 0,
  );
  check(
    "409 rename never fakes success or replays automatically",
    (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "PATCH" && call.path.startsWith("/saved-searches/")).length)) === patchCountBeforeConflict + 1 &&
      (await page.evaluate(() => window.fixture.savedList()[0].name)) === "Server changed 4",
  );
  await page.locator(".command-saved-rename button").nth(1).click();
  await page.waitForFunction(() => document.querySelector(".command-saved-rename") === null);
  check(
    "cancel restores the unchanged saved row without losing current query/chips",
    (await page.locator(".command-saved-open b").textContent()) === "새 비공개 이름" &&
      (await page.locator(".q input").inputValue()) === "토끼" &&
      (await page.locator('[data-filter="source"] input').inputValue()) === "workspace:source-b",
  );
  // Stale version 409 on criteria update preserves current typed query/mode/chips.
  await page.locator(".command-saved-update").click();
  await savedError.waitFor();
  await waitFrames();
  check(
    "409 criteria update preserves typed query/mode/chips with stale error",
    (await savedError.textContent()) === copy.ko.savedStale &&
      (await page.locator(".q input").inputValue()) === "토끼" &&
      (await page.locator(".seg button").nth(1).getAttribute("aria-pressed")) === "true" &&
      (await page.locator('[data-filter="source"] input').inputValue()) === "workspace:source-b",
  );
  // Delete removes the saved item and never replays.
  const deleteBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "DELETE" && call.path.startsWith("/saved-searches/")).length);
  await page.locator(".command-saved-delete").click();
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 0);
  await waitFrames();
  check(
    "delete removes saved search once and clears saved errors",
    (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "DELETE" && call.path.startsWith("/saved-searches/")).length)) === deleteBefore + 1 &&
      (await savedError.count()) === 0 &&
      (await page.locator(".command-saved-empty").textContent()) === copy.ko.savedEmpty &&
      (await page.evaluate(() => localStorage.length)) === 0,
  );

  // Unreadable/truncated 2xx responses never claim success or replay mutations.
  await reset("en");
  await content();
  await input.fill("토끼");
  await savedCreateInput.fill("Original saved");
  await savedCreateButton.click();
  await savedItems.first().waitFor();
  const originalId = await page.evaluate(() => window.fixture.savedList()[0].id);
  await page.evaluate((id) => {
    window.fixture.savedOverrides.push({
      method: "PATCH",
      path: "/saved-searches/" + id,
      mode: "raw",
      payload: { id, name: "Truncated", query_text: "토끼", mode: "keyword", filters: {} },
    });
  }, originalId);
  const truncatedPatchBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "PATCH").length);
  const truncatedPatchGetBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length);
  await page.locator(".command-saved-rename-btn").click();
  await page.locator(".command-saved-rename input").fill("Truncated");
  await page.locator(".command-saved-rename button[type=submit]").click();
  await page.waitForFunction((expected) => document.querySelector(".command-saved-error")?.textContent === expected, copy.en.savedUnreadable);
  await waitFrames();
  check(
    "truncated 2xx rename response shows localized error and preserves edits without fake success",
    (await savedError.textContent()) === copy.en.savedUnreadable &&
      (await page.locator(".command-saved-rename input").inputValue()) === "Truncated" &&
      (await page.evaluate(() => window.fixture.savedList()[0].name)) === "Original saved" &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "PATCH").length)) === truncatedPatchBefore + 1 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length)) === truncatedPatchGetBefore + 1,
  );
  await page.locator(".command-saved-rename button").nth(1).click();
  await page.waitForFunction(() => document.querySelector(".command-saved-rename") === null);
  await page.evaluate(() => {
    window.fixture.savedOverrides.push({
      method: "POST",
      path: "/saved-searches",
      mode: "raw",
      payload: { id: "broken" },
    });
  });
  const truncatedPostBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length);
  const truncatedPostGetBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length);
  await savedCreateInput.fill("Broken save");
  await savedCreateButton.click();
  await page.waitForFunction((expected) => document.querySelector(".command-saved-error")?.textContent === expected, copy.en.savedUnreadable);
  await page.waitForFunction((count) => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length === count, truncatedPostGetBefore + 1);
  await waitFrames();
  check(
    "truncated 2xx save response never fakes success, never replays POST, and runs a recovery GET",
    (await savedItems.count()) === 1 &&
      (await savedCreateInput.inputValue()) === "Broken save" &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length)) === truncatedPostBefore + 1 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length)) === truncatedPostGetBefore + 1 &&
      (await page.evaluate(() => window.fixture.savedList().length)) === 1,
  );
  await page.evaluate((id) => {
    window.fixture.savedOverrides.push({
      method: "DELETE",
      path: "/saved-searches/" + id,
      mode: "raw",
      payload: { id, deleted: false },
    });
  }, originalId);
  const truncatedDeleteBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "DELETE").length);
  const truncatedDeleteGetBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length);
  await page.locator(".command-saved-delete").click();
  await page.waitForFunction((expected) => document.querySelector(".command-saved-error")?.textContent === expected, copy.en.savedUnreadable);
  await page.waitForFunction((count) => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length === count, truncatedDeleteGetBefore + 1);
  await waitFrames();
  check(
    "truncated 2xx delete response keeps the item, takes a recovery GET, and never replays DELETE",
    (await savedItems.count()) === 1 &&
      (await savedError.textContent()) === copy.en.savedUnreadable &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "DELETE").length)) === truncatedDeleteBefore + 1 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length)) === truncatedDeleteGetBefore + 1,
  );

  // Reopening a saved search whose collection/folder is gone fails closed with
  // localized sanitized EN/KO errors, clears stale options, and keeps the chip.
  const staleCases = [
    {
      key: "collection",
      filters: { collection_id: "11111111-1111-4111-8111-111111111111" },
      status: 400,
      message: "Invalid search filter",
    },
    {
      key: "folder",
      filters: { parent_id: "22222222-2222-4222-8222-222222222222" },
      status: 400,
      message: "Invalid search filter",
    },
    {
      key: "membership",
      filters: { collection_id: "11111111-1111-4111-8111-111111111111" },
      status: 403,
      message: "Workspace membership required",
    },
  ];
  for (const language of ["en", "ko"]) {
    for (const staleCase of staleCases) {
      const staleSaved = {
        id: "saved-stale-" + staleCase.key,
        name: "Stale " + staleCase.key,
        query_text: "토끼",
        mode: "keyword",
        filters: staleCase.filters,
        version: 1,
        created_at: "2026-12-31T10:00:00.000000Z",
        updated_at: "2026-12-31T10:00:00.000000Z",
      };
      await page.goto(origin);
      await page.waitForFunction(() => typeof window.fixture?.remount === "function");
      await page.evaluate(({ language, staleSaved }) => {
        window.fixture.savedByContext["workspace:fixture:alpha:0"] = [staleSaved];
        window.fixture.remount({ language });
      }, { language, staleSaved });
      await page.waitForFunction(() => document.querySelector(".q input") && document.querySelectorAll(".command-saved-item").length === 1);
      await content();
      await input.fill("토끼");
      const staleBefore = await pendingCount();
      await searchButton.click();
      await page.waitForFunction((n) => window.fixture.pending.length === n, staleBefore + 1);
      await page.evaluate((index) => window.fixture.resolve(index, ["alpha"]), staleBefore);
      await options.first().waitFor();
      check(`${language} ${staleCase.key} stale saved search starts with visible options`, (await options.count()) === 1);
      await page.locator(".command-saved-open").click();
      await page.waitForFunction((n) => window.fixture.pending.length === n, staleBefore + 2);
      check(
        `${language} ${staleCase.key} reopening clears stale options and preserves stale chip`,
        (await options.count()) === 0 && (await page.locator(".command-chip").count()) === 1,
      );
      const staleFilterKey = Object.keys(staleCase.filters)[0];
      const staleFilterValue = staleCase.filters[staleFilterKey];
      const stalePath = await page.evaluate((index) => new URL(window.fixture.pending[index].path, "https://x.invalid"), staleBefore + 1);
      check(
        `${language} ${staleCase.key} reopening never drops stale filter or widens scope`,
        stalePath.searchParams.get("q") === "토끼" &&
          stalePath.searchParams.get("mode") === "keyword" &&
          stalePath.searchParams.get(staleFilterKey) === staleFilterValue &&
          (staleCase.key === "folder"
            ? (await page.locator('[data-filter="folder"] select').inputValue()) === staleFilterValue
            : (await page.locator('[data-filter="collection"] input').inputValue()) === staleFilterValue),
      );
      await page.evaluate(({ index, status, message }) => window.fixture.reject(index, status, message), {
        index: staleBefore + 1,
        status: staleCase.status,
        message: staleCase.message,
      });
      await page.waitForFunction((expected) => document.querySelector(".command-state")?.textContent === expected, copy[language].filterError);
      check(
        `${language} ${staleCase.key} stale saved filter shows sanitized localized error and keeps chip`,
        (await page.locator(".command-state").textContent()) === copy[language].filterError &&
          (await options.count()) === 0 &&
          (await page.locator(".command-chip").count()) === 1 &&
          (await page.locator(".q input").inputValue()) === "토끼" &&
          (await page.locator(".seg button").nth(1).getAttribute("aria-pressed")) === "true",
      );
    }
  }

  // Workspace/session switch clears/reloads saved searches immediately and
  // ignores stale out-of-order list and mutation responses.
  await reset("en");
  await content();
  await input.fill("Context A query");
  await savedCreateInput.fill("Search A");
  await savedCreateButton.click();
  await savedItems.first().waitFor();
  const savedA = await page.evaluate(() => JSON.parse(JSON.stringify(window.fixture.savedList()[0])));
  const savedB = { ...savedA, id: "saved-b", name: "Search B", query_text: "Context B query" };
  const savedC = { ...savedA, id: "saved-c", name: "Search C", query_text: "Context C query" };
  const savedD = { ...savedA, id: "saved-d", name: "Search D", query_text: "Context D query" };
  await page.evaluate(() => {
    window.fixture.savedOverrides.push({ method: "GET", path: "/saved-searches", mode: "pending" });
  });
  await page.evaluate((savedB) => window.fixture.setContext("workspace:other:beta:1", [savedB]), savedB);
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 0);
  check(
    "workspace switch clears prior saved searches immediately while reloading",
    (await savedItems.count()) === 0 &&
      (await page.evaluate(() => window.fixture.savedPending.filter((item) => item.method === "GET").length)) === 1,
  );
  await page.evaluate((savedC) => window.fixture.setContext("workspace:third:gamma:2", [savedC]), savedC);
  await page.waitForFunction(() => document.querySelector(".command-saved-open b")?.textContent === "Search C");
  await page.evaluate((savedB) => {
    const pendingItem = window.fixture.savedPending.find((item) => item.method === "GET");
    pendingItem.resolve([savedB]);
  }, savedB);
  await waitFrames();
  check(
    "out-of-order saved list response cannot overwrite newer workspace list",
    (await savedItems.count()) === 1 &&
      (await page.locator(".command-saved-open b").textContent()) === "Search C",
  );
  await page.evaluate(() => {
    window.fixture.savedOverrides.push({ method: "POST", path: "/saved-searches", mode: "pending" });
  });
  const stalePostBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length);
  await savedCreateInput.fill("Old context save");
  await savedCreateButton.click();
  await page.waitForFunction(() => window.fixture.savedPending.some((item) => item.method === "POST"));
  await page.evaluate((savedD) => window.fixture.setContext("workspace:fourth:delta:3", [savedD]), savedD);
  await page.waitForFunction(() => document.querySelector(".command-saved-open b")?.textContent === "Search D");
  await page.evaluate((savedA) => {
    const pendingItem = window.fixture.savedPending.find((item) => item.method === "POST");
    pendingItem.resolve(savedA);
  }, savedA);
  await waitFrames();
  check(
    "in-flight save from old context is ignored and never replayed after switch",
    (await savedItems.count()) === 1 &&
      (await page.locator(".command-saved-open b").textContent()) === "Search D" &&
      (await savedError.count()) === 0 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length)) === stalePostBefore + 1 &&
      (await savedCreateButton.isEnabled()),
  );

  // A late same-context list GET cannot overwrite a completed save.
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.fixture?.remount === "function");
  await page.evaluate(() => {
    window.fixture.savedOverrides.push({ method: "GET", path: "/saved-searches", mode: "pending" });
  });
  await page.evaluate(() => window.fixture.remount({ language: "en" }));
  await page.waitForFunction(() => window.fixture.savedPending.some((item) => item.method === "GET"));
  await content();
  await input.fill("토끼");
  await savedCreateInput.fill("Saved while loading");
  const lateSaveBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length);
  await savedCreateButton.click();
  await savedItems.first().waitFor();
  await page.evaluate(() => {
    const pendingItem = window.fixture.savedPending.find((item) => item.method === "GET");
    pendingItem.resolve([]);
  });
  await waitFrames();
  check(
    "late same-context list GET cannot overwrite a completed save",
    (await savedItems.count()) === 1 &&
      (await page.locator(".command-saved-open b").textContent()) === "Saved while loading" &&
      (await savedError.count()) === 0 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length)) === lateSaveBefore + 1,
  );

  // Interrupted nonempty initial GET: 1 existing + create 2nd reconciles via
  // a fresh context-guarded GET so both rows remain visible.
  const existingRow = validatorRow({
    id: "saved-existing-1",
    name: "Existing one",
    query_text: "기존",
  });
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.fixture?.remount === "function");
  await page.evaluate((row) => {
    window.fixture.savedByContext["workspace:fixture:alpha:0"] = [row];
    window.fixture.savedOverrides.push({ method: "GET", path: "/saved-searches", mode: "pending" });
    window.fixture.remount({ language: "en" });
  }, existingRow);
  await page.waitForFunction(() => window.fixture.savedPending.some((item) => item.method === "GET"));
  await content();
  await input.fill("토끼");
  await savedCreateInput.fill("Second search");
  const nonemptyGetBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length);
  await savedCreateButton.click();
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 2);
  check(
    "interrupted nonempty initial GET reconciles a create with a fresh GET showing both rows",
    (await savedItems.count()) === 2 &&
      (await page.locator(".command-saved-open b").allTextContents()).sort().join("|") === "Existing one|Second search" &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length)) === nonemptyGetBefore + 1 &&
      (await page.evaluate(() => window.fixture.savedList().length)) === 2,
  );
  await page.evaluate((row) => {
    const pendingItem = window.fixture.savedPending.find((item) => item.method === "GET");
    pendingItem.resolve([row]);
  }, existingRow);
  await waitFrames();
  check(
    "late initial snapshot cannot remove the second row after reconciliation GET",
    (await savedItems.count()) === 2 &&
      (await page.locator(".command-saved-open b").allTextContents()).sort().join("|") === "Existing one|Second search",
  );

  // Interrupted full list: 50 existing + 409 limit rejection reconciles with
  // a fresh GET so all 50 rows load and the user can delete one.
  const capRows = Array.from({ length: 50 }, (_, index) =>
    validatorRow({ id: `saved-cap-${index}`, name: `Cap ${index}`, query_text: `토끼 ${index}` }),
  );
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.fixture?.remount === "function");
  await page.evaluate((rows) => {
    window.fixture.savedByContext["workspace:fixture:alpha:0"] = rows;
    window.fixture.savedOverrides.push({ method: "GET", path: "/saved-searches", mode: "pending" });
    window.fixture.savedOverrides.push({
      method: "POST",
      path: "/saved-searches",
      mode: "reject",
      status: 409,
      message: "Saved search limit reached",
    });
    window.fixture.remount({ language: "en" });
  }, capRows);
  await page.waitForFunction(() => window.fixture.savedPending.some((item) => item.method === "GET"));
  await content();
  await input.fill("토끼");
  await savedCreateInput.fill("Over limit");
  const capGetBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length);
  const capPostBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length);
  await savedCreateButton.click();
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 50);
  await waitFrames();
  check(
    "interrupted 50-row list reconciles a 409 limit rejection via one fresh GET without replay",
    (await savedItems.count()) === 50 &&
      (await savedError.textContent()) === copy.en.savedLimit &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "GET" && call.path === "/saved-searches").length)) === capGetBefore + 1 &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length)) === capPostBefore + 1 &&
      (await page.evaluate(() => window.fixture.savedList().length)) === 50,
  );
  await page.evaluate(() => {
    const pendingItem = window.fixture.savedPending.find((item) => item.method === "GET");
    pendingItem.resolve([]);
  });
  await waitFrames();
  check("late empty initial snapshot cannot hide the 50 reconciled rows", (await savedItems.count()) === 50);
  await page.locator(".command-saved-delete").first().click();
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 49);
  check(
    "reconciled 50-row list lets the user delete one saved search",
    (await savedItems.count()) === 49 &&
      (await page.evaluate(() => window.fixture.savedList().length)) === 49,
  );

  // Mixed saved list with 251-emoji and exact 500-code-point queries loads;
  // the save-name editor clamps by Unicode code points, not UTF-16 units.
  const emojiRows = [
    validatorRow({ id: "saved-emoji-251", name: "이모지 검색", query_text: emoji.repeat(251) }),
    validatorRow({
      id: "saved-emoji-500",
      name: emoji.repeat(100),
      query_text: emoji.repeat(500),
      mode: "hybrid",
      filters: { source: "local-wiki" },
    }),
    validatorRow({ id: "saved-normal", name: "Normal", query_text: "토끼" }),
  ];
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.fixture?.remount === "function");
  await page.evaluate((rows) => {
    window.fixture.savedByContext["workspace:fixture:alpha:0"] = rows;
    window.fixture.remount({ language: "ko" });
  }, emojiRows);
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 3);
  check(
    "mixed 251-emoji and exact 500-code-point saved list remains readable",
    (await savedItems.count()) === 3 && (await savedError.count()) === 0,
  );
  await content();
  await savedCreateInput.fill(emoji.repeat(120));
  check(
    "saved name editor clamps at 100 Unicode code points",
    Array.from(await savedCreateInput.inputValue()).length === 100,
  );
  const overQueryPostBefore = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length);
  await input.fill(emoji.repeat(501));
  await savedCreateInput.fill("Over query");
  await savedCreateButton.click();
  await savedError.waitFor();
  check(
    "501-code-point query is rejected locally with localized error and no POST",
    (await savedError.textContent()) === copy.ko.savedInvalid &&
      (await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").length)) === overQueryPostBefore,
  );
  await input.fill(emoji.repeat(500));
  await savedCreateInput.fill("Exact 500");
  await savedCreateButton.click();
  await page.waitForFunction(() => document.querySelectorAll(".command-saved-item").length === 4);
  const exactQueryCall = await page.evaluate(() => window.fixture.calls.filter((call) => call.method === "POST").at(-1));
  check(
    "exact 500-code-point query saves through the editor",
    exactQueryCall?.body?.query_text === emoji.repeat(500) && (await savedError.count()) === 0,
  );

  // Reopened UTC timestamp bounds stay visibly editable with full precision
  // and displayed values exactly match executed search parameters.
  for (const language of ["en", "ko"]) {
    const timestampSaved = validatorRow({
      id: "saved-stamped",
      name: "Stamped search",
      query_text: "토끼",
      filters: {
        updated_after: "2026-12-01T05:30:00Z",
        updated_before: "2026-12-31T23:59:59.500000Z",
      },
    });
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.fixture?.remount === "function");
    await page.evaluate(({ language, timestampSaved }) => {
      window.fixture.savedByContext["workspace:fixture:alpha:0"] = [timestampSaved];
      window.fixture.remount({ language });
    }, { language, timestampSaved });
    await page.waitForFunction(() => document.querySelector(".command-saved-open b")?.textContent === "Stamped search");
    const timestampBefore = await pendingCount();
    await page.locator(".command-saved-open").click();
    await page.waitForFunction((n) => window.fixture.pending.length === n, timestampBefore + 1);
    await page.waitForFunction(() => document.querySelectorAll('[data-filter="updated"] input').length === 2);
    const stampInputs = page.locator('[data-filter="updated"] input');
    const shownAfter = await stampInputs.nth(0).inputValue();
    const shownBefore = await stampInputs.nth(1).inputValue();
    const firstStampPath = await page.evaluate((index) => new URL(window.fixture.pending[index].path, "https://x.invalid"), timestampBefore);
    check(
      `${language} reopened timestamp bounds display exact UTC values in editable text inputs`,
      shownAfter === "2026-12-01T05:30:00Z" &&
        shownBefore === "2026-12-31T23:59:59.500000Z" &&
        (await stampInputs.nth(0).getAttribute("type")) === "text" &&
        (await stampInputs.nth(1).getAttribute("type")) === "text",
    );
    check(
      `${language} displayed and executed timestamp bounds agree for both bounds`,
      firstStampPath.searchParams.get("updated_after") === shownAfter &&
        firstStampPath.searchParams.get("updated_before") === shownBefore,
    );
    await page.evaluate((index) => window.fixture.resolve(index, ["alpha"]), timestampBefore);
    await options.first().waitFor();
    const editedThen = "2026-12-02T06:45:00.123456Z";
    await stampInputs.nth(0).fill(editedThen);
    check(
      `${language} edited timestamp keeps full precision displayed`,
      (await stampInputs.nth(0).inputValue()) === editedThen,
    );
    const editedSearchBefore = await pendingCount();
    await searchButton.click();
    await page.waitForFunction((n) => window.fixture.pending.length === n, editedSearchBefore + 1);
    const editedStampPath = await page.evaluate((index) => new URL(window.fixture.pending[index].path, "https://x.invalid"), editedSearchBefore);
    check(
      `${language} edited timestamp and unchanged sibling bound execute exactly as displayed`,
      editedStampPath.searchParams.get("updated_after") === editedThen &&
        editedStampPath.searchParams.get("updated_before") === shownBefore,
    );
    await page.evaluate((index) => window.fixture.resolve(index, ["alpha"]), editedSearchBefore);
  }

  // Layout and keyboard accessibility across desktop/mobile, light/dark, EN/KO.
  for (const language of ["en", "ko"]) {
    for (const width of [1440, 390]) {
      for (const theme of ["light", "dark"]) {
        const height = width === 390 ? 844 : 900;
        await page.setViewportSize({ width, height });
        await reset(language);
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        await content();
        await add("updated");
        await add("source");
        await add("folder");
        await add("collection");
        await page.locator('[data-filter="updated"] input').nth(0).fill("2026-12-01");
        await page.locator('[data-filter="updated"] input').nth(1).fill("2026-12-31");
        await page.locator('[data-filter="source"] input').fill("local-wiki");
        await page.locator('[data-filter="folder"] select').selectOption("folder");
        await page.locator('[data-filter="collection"] input').fill("11111111-1111-4111-8111-111111111111");
        await input.fill(language === "ko" ? "레이아웃 검색" : "Layout search");
        await page.locator(".command-saved-create input").fill(language === "ko" ? "레이아웃 저장" : "Layout saved");
        await page.locator(".command-saved-create button").click();
        await page.locator(".command-saved-item").waitFor();
        const fit = await noOverflow(width);
        const label = `${language} ${width} ${theme}`;
        check(`${label} dialog, chips and saved searches fit viewport without horizontal overflow`, fit.dialog && fit.page && fit.bar && fit.controls && fit.chips && fit.saved);
        check(
          `${label} localized chip and saved-search labels remain visible`,
          (await page.locator('[data-filter="source"] input').getAttribute("aria-label")) !== null &&
            (await addFilter.getAttribute("aria-label")) === copy[language].addFilter &&
            (await page.locator(".command-saved-title").textContent()) === copy[language].saved &&
            (await page.locator(".command-saved-open b").textContent()) === (language === "ko" ? "레이아웃 저장" : "Layout saved"),
        );
        await page.locator('[data-filter="source"] input').focus();
        check(`${label} chip input is keyboard focusable`, await page.locator('[data-filter="source"] input').evaluate((node) => node === document.activeElement));
        await page.keyboard.press("Tab");
        check(`${label} keyboard moves to the chip remove action`, await page.locator('[data-filter="source"] .command-chip-remove').evaluate((node) => node === document.activeElement));
        const removeStyle = await page.locator('[data-filter="source"] .command-chip-remove').evaluate((node) => {
          const style = getComputedStyle(node);
          return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, boxShadow: style.boxShadow, focusVisible: node.matches(':focus-visible') };
        });
        check(
          `${label} focused remove action has a visible outline`,
          removeStyle.outlineStyle !== "none" && parseFloat(removeStyle.outlineWidth) >= 2,
        );
        await page.screenshot({ path: `${output}/${language}-${width}-${theme}-filters.png` });
      }
    }
  }
  check("no page or console errors", failures.length === 0);
  writeFileSync(
    `${output}/report.json`,
    JSON.stringify(
      {
        testedHead: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        checks,
        passed: true,
        api: "injected; not real persistence",
        failures,
      },
      null,
      2,
    ),
  );
  console.log(`Command search filter regressions: ${checks} passed`);
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
