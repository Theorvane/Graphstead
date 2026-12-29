/** Synthetic isolated browser checks for derived adoption preview and confirmation gating. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE
  ? await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE)
  : createRequire(import.meta.url)("playwright-core");

const componentSource = readFileSync(
  new URL("../frontend/presentation/knowledge-adoption-preview.tsx", import.meta.url),
  "utf8",
);
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(componentSource), false, "adoption preview uses design tokens");
const cssSource = readFileSync(
  new URL("../app/static/workspace-shell.css", import.meta.url),
  "utf8",
);
const adoptionCss = cssSource.slice(cssSource.indexOf("/* Derived adoption preview:"));
assert.ok(adoptionCss.length > 0);
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(adoptionCss), false, "adoption CSS uses design tokens");

const digest = "a".repeat(64);
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../frontend/", import.meta.url)),
    loader: "tsx",
    contents: `import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nextProvider} from "react-i18next";
import {i18n} from "./presentation/i18n";
import {KnowledgeAdoptionSection} from "./presentation/knowledge-section";

const digest=${JSON.stringify(digest)};
const baseProposal={
  workspace_id:"workspace-fixture",
  derived_artifact_id:"artifact-fixture",
  derived_artifact_version:2,
  derived_payload_sha256:"1".repeat(64),
  generator_version:"derived-v1",
  rule_version:"rules-v1",
  schema_version:"schema-v1",
  canonical_target_note_id:"target-fixture",
  expected_target_revision:4,
  expected_revision:4,
  expected_target_body_sha256:"2".repeat(64),
  expected_manual_annotations_rev:7,
  mode:"append",
  proposed_body_sha256:"3".repeat(64),
  unified_diff:"--- canonical/target-fixture@r4\\n+++ proposed/target-fixture@after-r4\\n@@ -1,3 +1,4 @@\\n # Canonical\\n-Canonical removed line\\n+Derived proposal line\\n+Second derived line\\n Canonical tail",
  diff_sha256:"4".repeat(64),
  preserves_bom:true,
  line_ending:"crlf",
  ends_with_newline:true,
  source_preconditions:[{note_id:"source-alpha",revision:2,body_sha256:"5".repeat(64)}],
  required_access_version:9,
  manual_annotations_untouched:true,
  requires_human_confirmation:true,
  automatic_write_allowed:false,
  sharing_policy_gate_pending:true,
  execution_status:"preview_only_disabled",
  proposal_digest:"b".repeat(64),
  confirmation_digest:digest
};
const basePreview={
  proposal:baseProposal,
  accessible_sources:[
    {note_id:"source-alpha",title:"Accessible Source Alpha",revision:2,accessible:true},
    {note_id:"source-hidden",title:"RESTRICTED SECRET TITLE",revision:3,accessible:false},
    {note_id:"source-restricted",title:"RESTRICTED FLAG TITLE",revision:1,restricted:true},
    {note_id:"source-restricted-accessible",title:"RESTRICTED ACCESSIBLE TITLE",revision:1,restricted:true,accessible:true}
  ],
  canonical_markdown:"# Canonical\\nCanonical tail",
  proposed_markdown:"# Canonical\\nDerived proposal line\\nSecond derived line\\nCanonical tail",
  target_title:"Canonical Target Page",
  manual_annotations:{rev:7,tags:["manual-tag"],categories:["manual-category"],related:["manual-link"],suppressions:{}}
};
function withProposal(overrides,previewOverrides){
  return {...basePreview,...(previewOverrides||{}),proposal:{...baseProposal,...overrides}};
}
function withoutProposalKey(key){
  const proposal={...baseProposal};
  delete proposal[key];
  return {...basePreview,proposal};
}
function markdownRulePreview(){
  const copy={...basePreview,proposal:{...baseProposal,unified_diff:"--- canonical/target-fixture@r4\\n+++ proposed/target-fixture@after-r4\\n@@ -1,2 +1,2 @@\\n----\\n++++\\n Canonical tail"}};
  delete copy.canonical_markdown;
  delete copy.proposed_markdown;
  return copy;
}
const previews={
  base:basePreview,
  v3:withProposal({derived_artifact_version:3,expected_revision:5,confirmation_digest:"c".repeat(64),unified_diff:"--- canonical/target-fixture@r5\\n+++ proposed/target-fixture@after-r5\\n@@ -1,2 +1,3 @@\\n # Canonical\\n-v2 line\\n+v3 line\\n Canonical tail"},{canonical_markdown:"# Canonical\\nv2 line\\nCanonical tail",proposed_markdown:"# Canonical\\nv3 line\\nCanonical tail",target_title:"Canonical Target Page v3"}),
  noteA:withProposal({derived_artifact_id:"artifact-a",canonical_target_note_id:"target-a",confirmation_digest:"d".repeat(64)},{target_title:"Note A Target"}),
  noteB:withProposal({derived_artifact_id:"artifact-b",canonical_target_note_id:"target-b",confirmation_digest:"e".repeat(64)},{target_title:"Note B Target"}),
  missingDigest:withoutProposalKey("confirmation_digest"),
  missingRevision:withoutProposalKey("expected_revision"),
  missingBoth:(()=>{const proposal={...baseProposal};delete proposal.confirmation_digest;delete proposal.expected_revision;return {...basePreview,proposal};})(),
  markdownRule:markdownRulePreview()
};
const calls=[];
const deferred=[];
let nextError=null;
let holdCount=0;
const api=async(path,options)=>{
  const method=options?.method||"GET";
  calls.push({path,method,body:options?.body});
  if(path==="/knowledge/adoptions/confirm"){
    if(holdCount>0){
      holdCount--;
      return new Promise((resolve,reject)=>{
        deferred.push({
          resolve:(value={execution_status:"preview_only_disabled",proposal_digest:digest})=>resolve(value),
          reject:(status,detail)=>reject(Object.assign(new Error(detail||"failure"),{status}))
        });
      });
    }
    if(nextError){
      const failure=nextError;
      nextError=null;
      throw Object.assign(new Error(failure.detail),{status:failure.status});
    }
    return {execution_status:"preview_only_disabled",proposal_digest:digest};
  }
  throw new Error("Unexpected fixture request "+method+" "+path);
};
window.adoptionFixture={
  calls,
  deferred,
  notifyCount:0,
  setNextError:(failure)=>{nextError=failure},
  holdNextConfirm:()=>{holdCount+=1},
  resolveDeferred:(index,value)=>{deferred[index].resolve(value)},
  rejectDeferred:(index,status,detail)=>{deferred[index].reject(status,detail)},
  setMode:()=>{},
  setPreviewKey:()=>{},
  setStale:()=>{},
  setCurrentRevision:()=>{}
};
function Bridge(){
  const [mode,setMode]=useState("ready");
  const [previewKey,setPreviewKey]=useState("base");
  const [stale,setStale]=useState(false);
  const [currentRevision,setCurrentRevision]=useState(undefined);
  window.adoptionFixture.setMode=(next)=>setMode(next);
  window.adoptionFixture.setPreviewKey=(next)=>setPreviewKey(next);
  window.adoptionFixture.setStale=(next)=>setStale(Boolean(next));
  window.adoptionFixture.setCurrentRevision=(next)=>setCurrentRevision(next);
  if(mode==="none")return <KnowledgeAdoptionSection api={api} preview={null}/>;
  if(mode==="disabled")return <KnowledgeAdoptionSection api={api} preview={null} unavailable/>;
  return <KnowledgeAdoptionSection api={api} preview={previews[previewKey]||previews.base} stale={stale} currentRevision={currentRevision} onNotify={()=>{window.adoptionFixture.notifyCount+=1;}}/>;
}
document.documentElement.dataset.theme=localStorage.getItem("wiki-theme")||"light";
createRoot(document.getElementById("root")).render(<I18nextProvider i18n={i18n}><Bridge/></I18nextProvider>);
`,
  },
  bundle: true,
  write: false,
  outdir: "/bundle",
  entryNames: "editor",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
});
const assets = new Map(bundle.outputFiles.map((file) => [file.path.split("/").at(-1), file.contents]));
for (const name of [
  "tokens.css",
  "themes.css",
  "components.css",
  "workspace.css",
  "workspace-shell.css",
  "vendor/theorvane/src/styles.css",
  "vendor/theorvane/tokens/tokens.css",
  "vendor/theorvane/themes/theorvane.css",
]) {
  assets.set(name, readFileSync(join(root, "app/static", name)));
}
const server = createServer((request, response) => {
  const name = new URL(request.url, "http://127.0.0.1").pathname.slice(1);
  if (!name) {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/themes.css"><link rel="stylesheet" href="/components.css"><link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/workspace-shell.css"><style>html,body{margin:0;background:var(--ground);color:var(--ink);font-family:var(--font)}#root{max-width:100%;padding:12px;box-sizing:border-box}</style><div id="root"></div><script src="/editor.js"></script>',
    );
  } else if (assets.has(name)) {
    response.setHeader(
      "Content-Type",
      extname(name) === ".css" ? "text/css" : "text/javascript; charset=utf-8",
    );
    response.end(assets.get(name));
  } else if (existsSync(join(root, "app/static", name))) {
    response.end(readFileSync(join(root, "app/static", name)));
  } else {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const labels = {
  en: {
    heading: "Review derived adoption",
    confirm: "Confirm and submit adoption",
    stale: "This preview is stale",
    staleError: "Refresh the preview",
    forbidden: "You no longer have permission to confirm this proposal.",
    disabled: "Derived adoption is off",
    missing404: "returned 404",
  },
  ko: {
    heading: "파생 채택 검토",
    confirm: "확인 후 채택 제출",
    stale: "이 미리보기는 오래되었습니다",
    staleError: "새로고침하세요",
    forbidden: "이 제안을 확인할 권한이 더 이상 없습니다.",
    disabled: "파생 채택 꺼짐",
    missing404: "404가 반환되었습니다",
  },
};

function sweepText() {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const pixel = (color) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  };
  const luminance = (rgb) =>
    rgb
      .slice(0, 3)
      .map((value) => value / 255)
      .map((value) =>
        value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
      )
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const rows = [];
  for (const element of document.querySelectorAll(".adoption-preview *")) {
    if (
      !element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
      element.closest(":disabled,[aria-disabled=true],[data-disabled],.vh,svg")
    )
      continue;
    const field = element.matches("input:not([type=checkbox],[type=file]),textarea");
    if (
      !field &&
      !Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
      )
    )
      continue;
    if (getComputedStyle(element).color === "rgba(0, 0, 0, 0)") continue;
    let background = [0, 0, 0, 0];
    for (let node = element; node && background[3] < 255; node = node.parentElement) {
      background = pixel(getComputedStyle(node).backgroundColor);
    }
    if (background[3] < 255) background = pixel(getComputedStyle(document.body).backgroundColor);
    const foreground = luminance(pixel(getComputedStyle(element).color));
    const behind = luminance(background);
    rows.push({
      ratio: (Math.max(foreground, behind) + 0.05) / (Math.min(foreground, behind) + 0.05),
      text: (element.textContent || "").trim().slice(0, 40),
    });
  }
  rows.sort((a, b) => a.ratio - b.ratio);
  return { count: rows.length, lowest: rows[0] || { ratio: 0, text: "" } };
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
let failures = 0;
try {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["en", "ko"]) {
        const page = await browser.newPage({
          locale: lang === "ko" ? "ko-KR" : "en-US",
          viewport: { width, height },
          colorScheme: theme,
        });
        page.setDefaultTimeout(2500);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript(
          ({ theme, lang }) => {
            localStorage.setItem("wiki-theme", theme);
            localStorage.setItem("graphstead-lang", lang);
          },
          { theme, lang },
        );
        try {
          await page.goto(origin + "/");
          const preview = page.locator(".knowledge-section .adoption-preview");
          const tag = `${width} ${height} ${theme} ${lang}`;
          const twoFrames = () =>
            page.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(resolve)),
                ),
            );
          const calls = () => page.evaluate(() => window.adoptionFixture.calls.length);
          const deferredLength = () =>
            page.evaluate(() => window.adoptionFixture.deferred.length);
          async function waitReady() {
            await preview.waitFor();
            await page.waitForFunction(() => {
              const root = document.querySelector(".knowledge-section .adoption-preview");
              return Boolean(root) && root.getAttribute("data-adoption-state") !== "pending";
            });
          }
          async function checkOverflow(label) {
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
              true,
              `${tag} ${label} document horizontal overflow`,
            );
            assert.equal(
              await preview.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
              true,
              `${tag} ${label} preview horizontal overflow`,
            );
          }
          async function setPreview(key, options = {}) {
            await page.evaluate(() => window.adoptionFixture.setMode("none"));
            await page.locator(".adoption-preview").waitFor({ state: "hidden" });
            await page.evaluate((next) => window.adoptionFixture.setPreviewKey(next), key);
            await page.evaluate(
              (value) => window.adoptionFixture.setStale(value),
              Boolean(options.stale),
            );
            await page.evaluate(
              (value) => window.adoptionFixture.setCurrentRevision(value),
              options.currentRevision,
            );
            if (options.error) {
              await page.evaluate(
                (failure) => window.adoptionFixture.setNextError(failure),
                options.error,
              );
            }
            await page.evaluate(() => window.adoptionFixture.setMode("ready"));
            await waitReady();
          }
          async function waitEnabledSubmit() {
            await page.waitForFunction(() => {
              const button = document.querySelector(".adoption-submit");
              return Boolean(button) && !button.disabled;
            });
            await page.evaluate(() =>
              Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
            );
          }
          async function confirmOnce() {
            const before = await calls();
            await preview.locator(".adoption-check input").check();
            await waitEnabledSubmit();
            await preview.locator(".adoption-submit").click();
            await page.waitForFunction(
              (expected) => window.adoptionFixture.calls.length === expected,
              before + 1,
            );
          }
          async function holdAndConfirm() {
            const before = await calls();
            const deferredStart = await deferredLength();
            await page.evaluate(() => window.adoptionFixture.holdNextConfirm());
            await preview.locator(".adoption-check input").check();
            await waitEnabledSubmit();
            await preview.locator(".adoption-submit").click();
            await page.waitForFunction(
              ({ expectedCalls, expectedDeferred }) =>
                window.adoptionFixture.calls.length === expectedCalls &&
                window.adoptionFixture.deferred.length === expectedDeferred &&
                document
                  .querySelector(".knowledge-section .adoption-preview")
                  ?.getAttribute("data-adoption-pending") === "true",
              { expectedCalls: before + 1, expectedDeferred: deferredStart + 1 },
            );
            return { before, deferredStart };
          }
          await waitReady();
          assert.deepEqual(await page.evaluate(() => window.adoptionFixture.calls), []);
          await twoFrames();
          assert.deepEqual(
            await page.evaluate(() => window.adoptionFixture.calls),
            [],
            `${tag} mounts without auto-apply or preview requests`,
          );
          assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
          const text = await preview.innerText();
          assert.ok(text.includes(labels[lang].heading), text);
          assert.ok(text.includes(labels[lang].confirm), text);
          // Source-inherited permission notice names only accessible, unrestricted sources.
          assert.equal(
            await preview.locator('[data-adoption-permissions="source-inherited"]').count(),
            1,
          );
          assert.equal(await preview.locator(".adoption-source-list li").count(), 1);
          assert.equal(
            await preview.locator(".adoption-source-list li").innerText(),
            "Accessible Source Alpha",
          );
          for (const hidden of [
            "RESTRICTED SECRET TITLE",
            "RESTRICTED FLAG TITLE",
            "RESTRICTED ACCESSIBLE TITLE",
            "source-hidden",
            "source-restricted",
            "source-restricted-accessible",
          ]) {
            assert.equal(text.includes(hidden), false, hidden);
            assert.equal(
              (await preview.locator(".adoption-permissions").innerHTML()).includes(hidden),
              false,
              hidden,
            );
          }
          assert.equal(
            await preview.locator('[data-source-id="source-restricted-accessible"]').count(),
            0,
          );
          const permissionsText = await preview.locator(".adoption-permissions").innerText();
          assert.equal(/[0-9]/.test(permissionsText), false, permissionsText);
          // Canonical Markdown and derived proposal stay in separate columns.
          const canonical = preview.locator('[data-adoption-column="canonical"]');
          const derived = preview.locator('[data-adoption-column="derived"]');
          assert.ok((await canonical.locator("pre").innerText()).includes("# Canonical"));
          assert.equal(
            (await canonical.locator("pre").innerText()).includes("Derived proposal line"),
            false,
          );
          assert.ok((await derived.locator("pre").innerText()).includes("Derived proposal line"));
          assert.equal(
            await canonical.locator('[data-manual-annotations-untouched="true"]').count(),
            1,
          );
          assert.ok((await canonical.innerText()).includes("manual-tag"));
          assert.ok((await canonical.innerText()).includes("7"));
          assert.ok(
            (await preview.locator(".adoption-line.is-add").first().innerText()).includes("+"),
          );
          assert.ok((await preview.locator(".adoption-line.is-remove").count()) >= 1);

          // Missing authoritative confirmation pair disables submit and sends zero POSTs.
          for (const missingKey of ["missingDigest", "missingRevision", "missingBoth"]) {
            await setPreview(missingKey, { currentRevision: 4 });
            const beforeMissing = await calls();
            assert.equal(
              await preview.locator(".adoption-submit").isDisabled(),
              true,
              missingKey,
            );
            assert.equal(
              await preview.locator(".adoption-check input").isDisabled(),
              true,
              missingKey,
            );
            assert.equal(await preview.locator(".adoption-error").count(), 1, missingKey);
            await preview.locator("form").evaluate((form) => form.requestSubmit());
            await twoFrames();
            assert.equal(await calls(), beforeMissing, missingKey);
          }

          // Markdown horizontal rules and plus lines inside a hunk stay in both columns.
          await setPreview("markdownRule", { currentRevision: 4 });
          assert.equal(
            await preview.locator('[data-adoption-column="canonical"] pre').innerText(),
            "---",
          );
          assert.equal(
            await preview.locator('[data-adoption-column="derived"] pre').innerText(),
            "+++",
          );
          assert.equal(
            await preview.locator(".adoption-line.is-remove code").first().innerText(),
            "---",
          );
          assert.equal(
            await preview.locator(".adoption-line.is-add code").first().innerText(),
            "+++",
          );

          await setPreview("base", { currentRevision: 4 });
          await checkOverflow("ready populated preview");
          // Explicit checkbox + button gating; nothing auto-applies on open.
          const checkbox = preview.locator(".adoption-check input");
          const submit = preview.locator(".adoption-submit");
          assert.equal(await checkbox.isChecked(), false);
          assert.equal(await checkbox.isDisabled(), false);
          assert.equal(await submit.isDisabled(), true);
          await checkbox.check();
          await waitEnabledSubmit();
          assert.equal(await submit.isDisabled(), false);
          assert.deepEqual(await page.evaluate(() => window.adoptionFixture.calls), []);
          const aa = await page.evaluate(sweepText);
          assert.ok(aa.count >= 10, `${tag} AA sample count ${aa.count}`);
          assert.ok(aa.lowest.ratio >= 4.5, `${tag} AA ${JSON.stringify(aa)}`);
          await submit.click();
          await page.waitForFunction(() => window.adoptionFixture.calls.length === 1);
          await preview.locator(".adoption-success").waitFor();
          await page.waitForFunction(() => {
            const button = document.querySelector(".adoption-submit");
            return Boolean(button) && button.disabled;
          });
          const baseCalls = await page.evaluate(() => window.adoptionFixture.calls);
          assert.deepEqual(baseCalls, [
            {
              path: "/knowledge/adoptions/confirm",
              method: "POST",
              body: {
                derived_artifact_id: "artifact-fixture",
                derived_artifact_version: 2,
                canonical_target_note_id: "target-fixture",
                expected_revision: 4,
                confirmation_digest: digest,
                mode: "append",
                human_confirmed: true,
                auto_apply: false,
                modify_manual_annotations: false,
              },
            },
          ]);
          assert.equal(await checkbox.isChecked(), false);
          assert.equal(await submit.isDisabled(), true);
          await twoFrames();
          assert.equal(await calls(), 1);

          // Initial stale due to target revision mismatch disables confirmation.
          await setPreview("base", { currentRevision: 5 });
          assert.equal(await preview.getAttribute("data-adoption-stale"), "true");
          assert.ok(
            (await preview.locator(".adoption-banner.is-stale").innerText()).includes(
              labels[lang].stale,
            ),
          );
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);

          // 409 precondition stale disables after response and shows conflict/stale copy.
          await setPreview("base", {
            currentRevision: 4,
            error: { status: 409, detail: "precondition_stale" },
          });
          await confirmOnce();
          await preview.locator(".adoption-error").waitFor();
          await page.waitForFunction(
            () => document.querySelector(".adoption-preview")?.getAttribute("data-adoption-stale") === "true",
          );
          assert.equal(await preview.getAttribute("data-adoption-stale"), "true");
          assert.ok(
            (await preview.locator(".adoption-banner.is-stale").innerText()).includes(
              labels[lang].stale,
            ),
          );
          assert.ok(
            (await preview.locator(".adoption-error").innerText()).includes(
              labels[lang].staleError,
            ),
          );
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);

          // 403 forbidden disables further confirmation with explicit permission copy.
          const before403 = await calls();
          await setPreview("base", {
            currentRevision: 4,
            error: { status: 403, detail: "write_denied" },
          });
          await confirmOnce();
          await preview.locator(".adoption-error").waitFor();
          await page.waitForFunction(
            () => document.querySelector(".adoption-preview")?.getAttribute("data-adoption-state") === "forbidden",
          );
          assert.equal(await preview.getAttribute("data-adoption-state"), "forbidden");
          assert.equal(
            await preview.locator(".adoption-error").innerText(),
            labels[lang].forbidden,
          );
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
          assert.equal(await calls(), before403 + 1);

          // 404 unavailable renders the default-off disabled state with no follow-up spam.
          await setPreview("base", {
            currentRevision: 4,
            error: { status: 404, detail: "Adoption unavailable" },
          });
          await confirmOnce();
          await preview.locator(".adoption-banner.is-off").waitFor();
          assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
          assert.equal(await preview.getAttribute("data-adoption-unavailable"), "true");
          assert.ok((await preview.innerText()).includes(labels[lang].missing404));
          assert.equal(await preview.locator(".adoption-submit").count(), 0);
          const after404 = await calls();
          await twoFrames();
          assert.equal(await calls(), after404);

          // Late v2 completion cannot unlock or overwrite a pending v3 request.
          await setPreview("base", { currentRevision: 4 });
          const v2Hold = await holdAndConfirm();
          const digestV3 = "c".repeat(64);
          await page.evaluate(() => {
            window.adoptionFixture.setCurrentRevision(5);
            window.adoptionFixture.setPreviewKey("v3");
          });
          await page.waitForFunction(
            (expected) =>
              document.querySelector("[data-adoption-digest]")?.getAttribute("data-adoption-digest") ===
              expected,
            digestV3,
          );
          await page.waitForFunction(
            () =>
              document
                .querySelector(".knowledge-section .adoption-preview")
                ?.getAttribute("data-adoption-pending") === "false",
          );
          const v3Hold = await holdAndConfirm();
          await page.evaluate(
            (index) => window.adoptionFixture.rejectDeferred(index, 500, "synthetic_500"),
            v2Hold.deferredStart,
          );
          await twoFrames();
          assert.equal(await preview.getAttribute("data-adoption-pending"), "true");
          assert.equal(await preview.getAttribute("data-adoption-state"), "pending");
          assert.equal(await preview.getAttribute("data-adoption-stale"), "false");
          assert.equal(await preview.locator(".adoption-error").count(), 0);
          assert.equal(
            await preview.locator("[data-adoption-digest]").getAttribute("data-adoption-digest"),
            digestV3,
          );
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
          assert.equal(await calls(), v3Hold.before + 1);
          await page.evaluate(
            (index) => window.adoptionFixture.resolveDeferred(index),
            v3Hold.deferredStart,
          );
          await page.waitForFunction(
            (expected) =>
              window.adoptionFixture.calls.length === expected &&
              document
                .querySelector(".knowledge-section .adoption-preview")
                ?.getAttribute("data-adoption-pending") === "false",
            v3Hold.before + 1,
          );
          await preview.locator(".adoption-success").waitFor();
          assert.equal(
            await preview.locator("[data-adoption-digest]").getAttribute("data-adoption-digest"),
            digestV3,
          );
          assert.equal(await calls(), v3Hold.before + 1);
          assert.equal(await preview.locator(".adoption-check input").isChecked(), false);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);

          // Late note A success/403/409/404 must not alter note B status or errors.
          for (const outcome of [
            { name: "success" },
            { name: "403", status: 403, detail: "write_denied" },
            { name: "409", status: 409, detail: "precondition_stale" },
            { name: "404", status: 404, detail: "Adoption unavailable" },
          ]) {
            await setPreview("noteA", { currentRevision: 4 });
            const notifyBefore = await page.evaluate(() => window.adoptionFixture.notifyCount);
            const hold = await holdAndConfirm();
            await page.evaluate(() => window.adoptionFixture.setPreviewKey("noteB"));
            const digestB = "e".repeat(64);
            await page.waitForFunction(
              (expected) =>
                document
                  .querySelector("[data-adoption-digest]")
                  ?.getAttribute("data-adoption-digest") === expected,
              digestB,
            );
            await page.waitForFunction(
              () =>
                document
                  .querySelector(".knowledge-section .adoption-preview")
                  ?.getAttribute("data-adoption-pending") === "false",
            );
            if (outcome.name === "success") {
              await page.evaluate(
                (index) => window.adoptionFixture.resolveDeferred(index),
                hold.deferredStart,
              );
            } else {
              await page.evaluate(
                ({ index, status, detail }) =>
                  window.adoptionFixture.rejectDeferred(index, status, detail),
                { index: hold.deferredStart, status: outcome.status, detail: outcome.detail },
              );
            }
            await twoFrames();
            assert.equal(
              await preview.getAttribute("data-adoption-state"),
              "ready",
              `${tag} noteB ${outcome.name}`,
            );
            assert.equal(await preview.getAttribute("data-adoption-pending"), "false");
            assert.equal(await preview.getAttribute("data-adoption-stale"), "false");
            assert.equal(await preview.getAttribute("data-adoption-unavailable"), "false");
            assert.equal(await preview.locator(".adoption-success").count(), 0);
            assert.equal(await preview.locator(".adoption-error").count(), 0);
            assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
            assert.equal(await preview.locator(".adoption-banner.is-off").count(), 0);
            assert.equal(await preview.locator(".adoption-check input").isChecked(), false);
            assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
            assert.equal(
              await preview.locator("[data-adoption-digest]").getAttribute("data-adoption-digest"),
              digestB,
            );
            assert.equal(await calls(), hold.before + 1);
            assert.equal(
              await page.evaluate(() => window.adoptionFixture.notifyCount),
              notifyBefore,
            );
          }

          // Returning to the same pending proposal must not clear its in-flight guard.
          for (const outcome of [
            { name: "success" },
            { name: "500", status: 500, detail: "synthetic_500" },
          ]) {
            await setPreview("noteA", { currentRevision: 4 });
            const hold = await holdAndConfirm();
            const digestA = "d".repeat(64);
            const digestB = "e".repeat(64);
            await page.evaluate(() => window.adoptionFixture.setPreviewKey("noteB"));
            await page.waitForFunction(
              (expected) =>
                document
                  .querySelector("[data-adoption-digest]")
                  ?.getAttribute("data-adoption-digest") === expected,
              digestB,
            );
            await page.waitForFunction(
              () =>
                document
                  .querySelector(".knowledge-section .adoption-preview")
                  ?.getAttribute("data-adoption-pending") === "false",
            );
            await page.evaluate(() => window.adoptionFixture.setPreviewKey("noteA"));
            await page.waitForFunction(
              (expected) =>
                document
                  .querySelector("[data-adoption-digest]")
                  ?.getAttribute("data-adoption-digest") === expected,
              digestA,
            );
            await page.waitForFunction(
              () =>
                document
                  .querySelector(".knowledge-section .adoption-preview")
                  ?.getAttribute("data-adoption-pending") === "true",
            );
            assert.equal(
              await preview.getAttribute("data-adoption-state"),
              "pending",
              `${tag} A pending return ${outcome.name}`,
            );
            assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
            assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
            assert.equal(await calls(), hold.before + 1);
            await preview.locator("form").evaluate((form) => form.requestSubmit());
            await twoFrames();
            assert.equal(
              await calls(),
              hold.before + 1,
              `${tag} no duplicate POST A ${outcome.name}`,
            );
            assert.equal(await deferredLength(), hold.deferredStart + 1);
            if (outcome.name === "success") {
              await page.evaluate(
                (index) => window.adoptionFixture.resolveDeferred(index),
                hold.deferredStart,
              );
            } else {
              await page.evaluate(
                ({ index, status, detail }) =>
                  window.adoptionFixture.rejectDeferred(index, status, detail),
                { index: hold.deferredStart, status: outcome.status, detail: outcome.detail },
              );
            }
            await page.waitForFunction(
              () =>
                document
                  .querySelector(".knowledge-section .adoption-preview")
                  ?.getAttribute("data-adoption-pending") === "false",
            );
            await twoFrames();
            assert.equal(
              await preview.getAttribute("data-adoption-state"),
              "ready",
              `${tag} A cleared ${outcome.name}`,
            );
            assert.equal(await preview.locator(".adoption-success").count(), 0);
            assert.equal(await preview.locator(".adoption-error").count(), 0);
            assert.equal(await preview.locator(".adoption-check input").isDisabled(), false);
            assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
            assert.equal(await calls(), hold.before + 1);
            assert.equal(await deferredLength(), hold.deferredStart + 1);
          }

          // Populated ready-state overflow is checked before switching to disabled.
          await setPreview("base", { currentRevision: 4 });
          await checkOverflow("ready populated preview before disabled");
          const beforeDisabled = await calls();
          await page.evaluate(() => window.adoptionFixture.setMode("none"));
          await page.locator(".adoption-preview").waitFor({ state: "hidden" });
          assert.equal(await page.locator(".adoption-preview").count(), 0);
          await page.evaluate(() => window.adoptionFixture.setMode("disabled"));
          await preview.waitFor();
          assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
          assert.ok((await preview.innerText()).includes(labels[lang].disabled));
          assert.equal(await calls(), beforeDisabled);

          assert.deepEqual(errors, []);
          console.log("PASS", width, height, theme, lang);
        } catch (error) {
          failures++;
          console.error("FAIL", width, height, theme, lang, errors.slice(0, 2), error.stack);
          process.exitCode = 1;
        } finally {
          await page.close();
        }
      }
    }
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
if (failures === 0) console.log("knowledge-adoption-browser: all cases passed");
