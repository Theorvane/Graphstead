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
    contents: `
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nextProvider} from "react-i18next";
import {i18n} from "./presentation/i18n";
import {KnowledgeAdoptionSection} from "./presentation/knowledge-section";
import {KnowledgeAdoptionPreview} from "./presentation/knowledge-adoption-preview";

const digest=${JSON.stringify(digest)};
const preview={
  proposal:{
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
  },
  accessible_sources:[
    {note_id:"source-alpha",title:"Accessible Source Alpha",revision:2},
    {note_id:"source-hidden",title:"RESTRICTED SECRET TITLE",revision:3,accessible:false},
    {note_id:"source-restricted",title:"RESTRICTED FLAG TITLE",revision:1,restricted:true}
  ],
  canonical_markdown:"# Canonical\\nCanonical tail",
  proposed_markdown:"# Canonical\\nDerived proposal line\\nSecond derived line\\nCanonical tail",
  target_title:"Canonical Target Page",
  manual_annotations:{rev:7,tags:["manual-tag"],categories:["manual-category"],related:["manual-link"],suppressions:{}}
};
const calls=[];
let nextError=null;
const api=async(path,options)=>{
  const method=options?.method||"GET";
  calls.push({path,method,body:options?.body});
  if(path==="/knowledge/adoptions/confirm"){
    if(nextError){
      const failure=nextError;
      nextError=null;
      throw Object.assign(new Error(failure.detail),{status:failure.status});
    }
    return {execution_status:"preview_only_disabled",proposal_digest:digest};
  }
  throw new Error("Unexpected fixture request "+method+" "+path);
};
window.adoptionFixture={calls,setNextError:(failure)=>{nextError=failure},setMode:()=>{},setStale:()=>{},setCurrentRevision:()=>{}};
function Bridge(){
  const [mode,setMode]=useState("ready");
  const [stale,setStale]=useState(false);
  const [currentRevision,setCurrentRevision]=useState(undefined);
  window.adoptionFixture.setMode=(next)=>setMode(next);
  window.adoptionFixture.setStale=(next)=>setStale(Boolean(next));
  window.adoptionFixture.setCurrentRevision=(next)=>setCurrentRevision(next);
  if(mode==="none")return <KnowledgeAdoptionSection api={api} preview={null}/>;
  if(mode==="disabled")return <KnowledgeAdoptionSection api={api} preview={null} unavailable/>;
  return <KnowledgeAdoptionSection api={api} preview={preview} stale={stale} currentRevision={currentRevision} onNotify={(message)=>{window.adoptionFixture.notified=message}}/>;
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
    if (!field && ![..."childNodes"].some((node) => node.nodeType === 3 && node.textContent.trim()))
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
  return rows[0] || { ratio: 21, text: "" };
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
          await preview.waitFor();
          const tag = `${width} ${height} ${theme} ${lang}`;
          assert.deepEqual(await page.evaluate(() => window.adoptionFixture.calls), []);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
          assert.deepEqual(
            await page.evaluate(() => window.adoptionFixture.calls),
            [],
            `${tag} mounts without auto-apply or preview requests`,
          );
          assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
          const text = await preview.innerText();
          assert.ok(text.includes(labels[lang].heading), text);
          assert.ok(text.includes(labels[lang].confirm), text);
          // Source-inherited permission notice names only accessible sources.
          assert.equal(
            await preview.locator('[data-adoption-permissions="source-inherited"]').count(),
            1,
          );
          assert.equal(await preview.locator(".adoption-source-list li").count(), 1);
          assert.equal(
            await preview.locator(".adoption-source-list li").innerText(),
            "Accessible Source Alpha",
          );
          assert.equal(text.includes("RESTRICTED SECRET TITLE"), false, text);
          assert.equal(text.includes("RESTRICTED FLAG TITLE"), false, text);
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
          // Explicit checkbox + button gating; nothing auto-applies on open.
          const checkbox = preview.locator(".adoption-check input");
          const submit = preview.locator(".adoption-submit");
          assert.equal(await checkbox.isChecked(), false);
          assert.equal(await checkbox.isDisabled(), false);
          assert.equal(await submit.isDisabled(), true);
          await checkbox.check();
          assert.equal(await submit.isDisabled(), false);
          assert.deepEqual(await page.evaluate(() => window.adoptionFixture.calls), []);
          const lowest = await page.evaluate(sweepText);
          assert.ok(lowest.ratio >= 4.5, `${tag} AA ${JSON.stringify(lowest)}`);
          await submit.click();
          await page.waitForFunction(() => window.adoptionFixture.calls.length === 1);
          await preview.locator(".adoption-success").waitFor();
          const calls = await page.evaluate(() => window.adoptionFixture.calls);
          assert.deepEqual(calls, [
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
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
          assert.equal(await page.evaluate(() => window.adoptionFixture.calls.length), 1);

          async function remount(extra = {}) {
            await page.evaluate(() => window.adoptionFixture.setMode("none"));
            await page.locator(".adoption-preview").waitFor({ state: "hidden" });
            if (extra.stale !== undefined)
              await page.evaluate((value) => window.adoptionFixture.setStale(value), extra.stale);
            if (extra.currentRevision !== undefined)
              await page.evaluate(
                (value) => window.adoptionFixture.setCurrentRevision(value),
                extra.currentRevision,
              );
            if (extra.error)
              await page.evaluate((failure) => window.adoptionFixture.setNextError(failure), extra.error);
            await page.evaluate(() => window.adoptionFixture.setMode("ready"));
            await preview.waitFor();
          }
          async function confirmOnce() {
            await preview.locator(".adoption-check input").check();
            await preview.locator(".adoption-submit").click();
          }

          // Initial stale due to target revision mismatch disables confirmation.
          await remount({ stale: false, currentRevision: 5 });
          assert.equal(await preview.getAttribute("data-adoption-stale"), "true");
          assert.ok((await preview.locator(".adoption-banner.is-stale").innerText()).includes(labels[lang].stale));
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);

          // 409 precondition stale disables after response and shows conflict/stale copy.
          await remount({ currentRevision: 4, error: { status: 409, detail: "precondition_stale" } });
          await confirmOnce();
          await preview.locator(".adoption-error").waitFor();
          assert.equal(await preview.getAttribute("data-adoption-stale"), "true");
          assert.ok((await preview.locator(".adoption-banner.is-stale").innerText()).includes(labels[lang].stale));
          assert.ok(
            (await preview.locator(".adoption-error").innerText()).includes(labels[lang].staleError),
          );
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);

          // 403 forbidden disables further confirmation with explicit permission copy.
          const before403 = await page.evaluate(() => window.adoptionFixture.calls.length);
          await remount({ error: { status: 403, detail: "write_denied" } });
          await confirmOnce();
          await preview.locator(".adoption-error").waitFor();
          assert.equal(await preview.getAttribute("data-adoption-state"), "forbidden");
          assert.equal(
            await preview.locator(".adoption-error").innerText(),
            labels[lang].forbidden,
          );
          assert.equal(await preview.locator(".adoption-check input").isDisabled(), true);
          assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
          assert.equal(await page.evaluate(() => window.adoptionFixture.calls.length), before403 + 1);

          // 404 unavailable renders the default-off disabled state with no follow-up spam.
          await remount({ error: { status: 404, detail: "Adoption unavailable" } });
          await confirmOnce();
          await preview.locator(".adoption-banner.is-off").waitFor();
          assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
          assert.equal(await preview.getAttribute("data-adoption-unavailable"), "true");
          assert.ok((await preview.innerText()).includes(labels[lang].missing404));
          assert.equal(await preview.locator(".adoption-submit").count(), 0);
          const after404 = await page.evaluate(() => window.adoptionFixture.calls.length);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
          assert.equal(await page.evaluate(() => window.adoptionFixture.calls.length), after404);

          // Default-OFF deployment: explicit disabled state, still zero network requests.
          await page.evaluate(() => window.adoptionFixture.setMode("none"));
          await page.locator(".adoption-preview").waitFor({ state: "hidden" });
          assert.equal(await page.locator(".adoption-preview").count(), 0);
          await page.evaluate(() => window.adoptionFixture.setMode("disabled"));
          await preview.waitFor();
          assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
          assert.ok((await preview.innerText()).includes(labels[lang].disabled));
          assert.equal(await page.evaluate(() => window.adoptionFixture.calls.length), after404);

          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
            true,
          );
          assert.equal(
            await preview.evaluate(
              (element) => element.scrollWidth <= element.clientWidth + 1,
            ),
            true,
          );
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
