/** Isolated command-search filter chip UI tests. Injected APIs are not persistence proof. */
import assert from "node:assert/strict";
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
const pending=[];window.fixture={notes,pending,calls:[],opened:[],copied:[],denied:[],contextKey:'workspace:fixture:alpha:0',language:'ko'};
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.fixture.copied.push(value)}});
window.fixture.citation=(id='alpha',snippet='Synthetic passage for 토끼 filter result')=>({id,title:notes.find(n=>n.id===id)?.title||id,score:1,snippet,passage:snippet,revision:1,anchor:'alpha',heading:'Heading',start_line:1,end_line:3,citation_id:id+'-citation',content_hash:'synthetic',model_version:'synthetic',retrieval:['lexical'],url:'/?note='+id});
window.fixture.resolve=(index,ids=['alpha'])=>pending[index].resolve(ids.map(id=>window.fixture.citation(id)));
window.fixture.reject=(index,status=400,message='Invalid search filter')=>pending[index].reject(Object.assign(new Error(message),{status}));
const api=(path,options)=>{window.fixture.calls.push({path,method:options?.method||'GET'});
 if(path.startsWith('/search?'))return new Promise((resolve,reject)=>pending.push({path,resolve,reject}));
 if(path.startsWith('/notes/')){const id=path.slice(7);if(window.fixture.denied.includes(id))return Promise.reject(Object.assign(Error('Unavailable'),{status:404}));return Promise.resolve(notes.find(n=>n.id===id));}
 return Promise.reject(Error('Unexpected fixture route '+path));};
function Fixture(){const[open,setOpen]=useState(true),[key,setKey]=useState(0),[language,setLanguage]=useState('ko'),[rag,setRag]=useState(false);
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
      return {
        dialog: dialog.left >= 0 && dialog.right <= width + 1 && dialog.top >= 0 && dialog.bottom <= innerHeight + 1,
        page: document.documentElement.scrollWidth <= width + 1 && scrollY === 0,
        bar: bar.scrollWidth <= bar.clientWidth + 1 && barBounds.height > 0,
        controls: controls.every((rect) => rect.left >= 0 && rect.right <= width + 1 && rect.width > 0 && rect.height > 0),
        chips: [...document.querySelectorAll(".command-chip")].every((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= width + 1 && rect.top >= 0;
        }),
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
  await page.locator('[data-filter="updated"] input[type=date]').nth(0).fill("2026-12-01");
  await page.locator('[data-filter="updated"] input[type=date]').nth(1).fill("2026-12-31");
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
    (await page.locator('[data-filter="updated"] input[type=date]').nth(0).inputValue()) === "" &&
      (await page.locator('[data-filter="updated"] input[type=date]').nth(1).inputValue()) === "",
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
        await page.locator('[data-filter="updated"] input[type=date]').nth(0).fill("2026-12-01");
        await page.locator('[data-filter="updated"] input[type=date]').nth(1).fill("2026-12-31");
        await page.locator('[data-filter="source"] input').fill("local-wiki");
        await page.locator('[data-filter="folder"] select').selectOption("folder");
        await page.locator('[data-filter="collection"] input').fill("11111111-1111-4111-8111-111111111111");
        const fit = await noOverflow(width);
        const label = `${language} ${width} ${theme}`;
        check(`${label} dialog and chips fit viewport without horizontal overflow`, fit.dialog && fit.page && fit.bar && fit.controls && fit.chips);
        check(
          `${label} localized chip labels and add control remain visible`,
          (await page.locator('[data-filter="source"] input').getAttribute("aria-label")) !== null &&
            (await addFilter.getAttribute("aria-label")) === copy[language].addFilter,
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
