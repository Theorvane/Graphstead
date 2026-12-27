/** Isolated synthetic geometry probe; no service/persistence coverage. */
import assert from "node:assert/strict";
import { fork, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
const output = "test-results/code-scroll/current";
const codeLine =
  'const next = { clarity: true, noise: false, detail: "Preserve every character through the last column of this deliberately long synthetic line." };';
const sample =
  "# Field notes\n\nA quiet place to shape an idea. Select a passage to format it, or use the block menu to keep writing.\n\n- [x] Gather observations\n- [ ] Share the next draft\n\n> Small details make useful tools feel calm.\n\n```javascript\n// Keep every observation.\nconst next = { clarity: true, noise: false };\nconsole.log(next);\n```\n\n| Focus | Next step |\n| --- | --- |\n| Editor | Refine interactions |\n| Notes | Preserve the source |\n\n---\n\nKeep every idea connected.".replace(
    "const next = { clarity: true, noise: false };",
    codeLine,
  );
if (process.argv.includes("--serve")) {
  const require = createRequire(new URL("../frontend/package.json", import.meta.url));
  const { build } = require("esbuild");
  const result = await build({
    stdin: {
      contents: `
    import React, { useState, useEffect } from 'react';
    import { createRoot } from 'react-dom/client';
    import { Blocks } from './presentation/blocks';
    import { EditorView } from '@codemirror/view';
    import { resetNoteScroll } from './presentation/note-scroll';
    import '../app/static/tokens.css'; import '../app/static/components.css';
    import '../app/static/workspace.css'; import '../app/static/integration.css';
    const sample=${JSON.stringify(sample)};
    const escape=v=>v.replaceAll('&','&amp;').replaceAll('<','&lt;');
    const preview=value=>{
      const lines=value.trimEnd().split(String.fromCharCode(10)), fence=String.fromCharCode(96).repeat(3);
      if(lines[0].startsWith(fence)&&lines.at(-1)===fence)return '<pre><code>'+escape(lines.slice(1,-1).join(String.fromCharCode(10)))+'</code></pre>';
      if(value.startsWith('# '))return '<h1>'+escape(value.slice(2))+'</h1>';
      if(value.startsWith('> '))return '<blockquote>'+escape(value.slice(2))+'</blockquote>';
      if(value.startsWith('- '))return '<ul>'+lines.map(l=>'<li>'+escape(l.slice(2))+'</li>').join('')+'</ul>';
      return '<p>'+escape(value)+'</p>';
    };
    function App(){const [raw,setRaw]=useState(sample),[epoch,setEpoch]=useState(0);
      window.resetProbe=()=>{setRaw(sample);setEpoch(n=>n+1)};window.probeRaw=raw;
      window.probeCurrentContext={noteId:String(epoch),epoch};
      window.captureNavigationFrame=()=>{const target={noteId:String(epoch),epoch};window.releaseNavigationFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>resolve(resetNoteScroll(document.querySelector('main'),target,window.probeCurrentContext))))};
      window.probeCode=()=>{const view=EditorView.findFromDOM(document.querySelector('.cm-editor'));return {head:view.state.selection.main.head,hasFocus:view.hasFocus,coords:view.coordsAtPos(view.state.selection.main.head)}};
      useEffect(()=>{window.probeNavigationReady=false;requestAnimationFrame(()=>{resetNoteScroll(document.querySelector('main'),{noteId:String(epoch),epoch},window.probeCurrentContext);window.probeNavigationReady=true})},[epoch]);
      return <main className="probe-shell"><header className="probe-header" tabIndex={0}>Synthetic workspace geometry</header>
        <div className="scroll"><div className="page"><div className="probe-heading"><p>Product</p><h1>Product: Block editor field notes</h1><p>88 source words · Revision 1</p></div>
          <Blocks key={epoch} documentKey={String(epoch)} raw={raw} setRaw={setRaw} api={async(_,o)=>({html:o.body.blocks.map(preview)})}/>
        </div></div><footer className="probe-footer">Synthetic status and toolbar geometry</footer></main>;
    }createRoot(document.getElementById('probe')).render(<App/>);`,
      resolveDir: fileURLToPath(new URL("../frontend/", import.meta.url)),
      loader: "tsx",
    },
    bundle: true,
    minify: true,
    format: "esm",
    write: false,
    outdir: "/bundle",
    entryNames: "probe",
    loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
  });
  const assets = new Map(result.outputFiles.map((f) => [f.path.split("/").at(-1), f.contents]));
  const server = createServer((req, res) => {
    process.send({ request: req.url });
    const name = new URL(req.url, "http://127.0.0.1").pathname.slice(1);
    if (!name) {
      res.setHeader("Content-Type", "text/html");
      res.end(
        '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/probe.css"><style>html,body{margin:0}.probe-shell{display:flex;flex-direction:column;height:100dvh;min-height:0}.probe-header{height:106px;flex:none}.probe-footer{height:74px;flex:none}.probe-heading{height:200px}</style><div id="probe"></div><script>window.fixtureErrors=[];addEventListener("error",e=>fixtureErrors.push(e.message));addEventListener("unhandledrejection",e=>fixtureErrors.push(String(e.reason)))</script><script type="module" src="/probe.js"></script>',
      );
    } else if (assets.has(name)) {
      res.setHeader("Content-Type", name.endsWith(".css") ? "text/css" : "text/javascript");
      res.end(assets.get(name));
    } else res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.send({ url: `http://127.0.0.1:${server.address().port}`, assets: [...assets.keys()] });
} else {
  mkdirSync(output, { recursive: true });
  const child = fork(fileURLToPath(import.meta.url), ["--serve"], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const [{ url, assets }] = await once(child, "message");
  const requests = [];
  child.on("message", (message) => {
    if (message.request) requests.push(message.request);
  });
  const cli = process.env.GRAPHSTEAD_BROWSER_CLI;
  assert.ok(cli);
  const command = (args) => {
    const r = spawnSync(cli, [...args, "--json"], { encoding: "utf8", timeout: 45000 });
    const v = JSON.parse(r.stdout);
    assert.ok(r.status === 0 && v.ok, JSON.stringify(v.error));
    return v.result;
  };
  let page, profile;
  const report = {
    sample: "synthetic English",
    sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    assets,
    cases: [],
    passed: false,
  };
  report.scriptResponse = await fetch(url + "/probe.js").then(async (r) => ({
    status: r.status,
    start: (await r.text()).slice(0, 180),
  }));
  const act = (...args) => command([args[0], "--page", page, ...args.slice(1)]);
  const read = (expression) =>
    JSON.parse(act("eval", "--expression", `JSON.stringify(${expression})`).result);
  const releaseFrame = () =>
    JSON.parse(
      act(
        "eval",
        "--expression",
        "(async()=>JSON.stringify(await window.releaseNavigationFrame()))()",
      ).result,
    );
  const snapshot = () =>
    read(
      `(()=>{const rect=n=>{const r=n?.getBoundingClientRect();return r&&{top:r.top,bottom:r.bottom,left:r.left,right:r.right,height:r.height,width:r.width}};let n=document.querySelector('.cm-content')||document.querySelector('.blk[data-t="code"]');const ancestors=[];while(n){const s=getComputedStyle(n);ancestors.push({tag:n.tagName,class:n.className,rect:rect(n),scrollTop:n.scrollTop,scrollHeight:n.scrollHeight,clientHeight:n.clientHeight,overflow:s.overflow,overflowY:s.overflowY,position:s.position,transform:s.transform,scrollPadding:s.scrollPadding,scrollBehavior:s.scrollBehavior});n=n.parentElement}return {userAgent:navigator.userAgent,documentHasFocus:document.hasFocus(),viewport:{width:innerWidth,height:innerHeight,visual:visualViewport&&{height:visualViewport.height,offsetTop:visualViewport.offsetTop,pageTop:visualViewport.pageTop,scale:visualViewport.scale}},scroll:rect(document.querySelector('.scroll')),content:rect(document.querySelector('.cm-content')),tools:rect(document.querySelector('.milkdown-code-block .tools')),active:document.activeElement?.className,ancestors}})()`,
    );
  try {
    profile = command([
      "tab",
      "profile",
      "create",
      "--label",
      "M2 isolated code scroll",
      "--scope",
      "isolated",
    ]).profile.id;
    page = command(["tab", "create", "--url", url, "--profile", profile]).browserPageId;
    for (const width of [390, 1440])
      for (const theme of ["light", "dark"])
        for (const activation of ["pointer", "keyboard"]) {
          act(
            "viewport",
            "--width",
            String(width),
            "--height",
            width === 390 ? "844" : "900",
            "--scale",
            "1",
            ...(width === 390 ? ["--mobile"] : []),
          );
          act("goto", "--url", url);
          act("wait", "--selector", '.blk[data-t="code"] pre code');
          act(
            "eval",
            "--expression",
            `document.documentElement.dataset.theme=${JSON.stringify(theme)}`,
          );
          act("wait", "--fn", "window.probeNavigationReady===true");
          act(
            "eval",
            "--expression",
            "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
          );
          act("click", "--selector", '.blk[data-t="p"] [data-block-body]');
          act("wait", "--selector", '[contenteditable="true"]');
          act("focus", "--selector", '[contenteditable="true"]');
          act("keypress", "--key", "Meta+A");
          act("type", "--input", "/");
          act("wait", "--selector", ".block-command-option");
          act("keypress", "--key", "Escape");
          act("keypress", "--key", "Meta+A");
          act("type", "--input", "Passage tail");
          for (let i = 0; i < 12; i++) act("keypress", "--key", "ArrowLeft");
          for (let i = 0; i < 7; i++) act("keypress", "--key", "Shift+ArrowRight");
          act("wait", "--selector", '.milkdown-toolbar button[aria-label="Bold"]');
          act("keypress", "--key", "Escape");
          act("goto", "--url", url);
          act("wait", "--selector", '.blk[data-t="code"] pre code');
          act("wait", "--fn", "window.probeNavigationReady===true");
          act(
            "eval",
            "--expression",
            "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
          );
          const entry = { theme, width, activation, stages: [] };
          report.cases.push(entry);
          act("click", "--selector", ".probe-header");
          act(
            "eval",
            "--expression",
            "document.querySelector('.scroll').scrollTop=120;window.captureNavigationFrame()",
          );
          entry.normalReset =
            releaseFrame() && read("document.querySelector('.scroll').scrollTop") === 0;
          act(
            "eval",
            "--expression",
            "document.querySelector('.scroll').scrollTop=120;window.captureNavigationFrame();window.probeCurrentContext={noteId:'different-note',epoch:0}",
          );
          entry.staleNoteIgnored =
            !releaseFrame() && read("document.querySelector('.scroll').scrollTop") === 120;
          act(
            "eval",
            "--expression",
            "window.probeCurrentContext={noteId:'0',epoch:0};window.captureNavigationFrame();window.probeCurrentContext={noteId:'0',epoch:1}",
          );
          entry.staleEpochIgnored =
            !releaseFrame() && read("document.querySelector('.scroll').scrollTop") === 120;
          act(
            "eval",
            "--expression",
            "window.probeCurrentContext={noteId:'0',epoch:0};window.captureNavigationFrame();document.querySelector('#blocks').dataset.documentKey='old-rendered-note'",
          );
          entry.staleDomIgnored =
            !releaseFrame() && read("document.querySelector('.scroll').scrollTop") === 120;
          act(
            "eval",
            "--expression",
            "document.querySelector('#blocks').dataset.documentKey='0';window.captureNavigationFrame()",
          );
          releaseFrame();
          entry.stages.push({ stage: "before focus", ...snapshot() });
          act("eval", "--expression", "window.captureNavigationFrame()");
          if (activation === "pointer") {
            act("focus", "--selector", '.blk[data-t="code"]');
            const point = read(
              "(()=>{const n=document.querySelector('.blk[data-t=\"code\"] pre code').firstChild,r=document.createRange();r.setStart(n,0);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x+.5,y:b.y+b.height/2}})()",
            );
            act("mouse", "click", "--x", String(point.x), "--y", String(point.y));
          } else {
            act(
              "eval",
              "--expression",
              "document.querySelector('.blk[data-t=\"code\"]').previousElementSibling.focus()",
            );
            act("keypress", "--key", "ArrowDown");
            entry.keyboardRowResetSkipped = !releaseFrame();
            entry.keyboardRowVisible = read(
              '(()=>{const r=document.activeElement.getBoundingClientRect(),s=document.querySelector(".scroll").getBoundingClientRect();return document.activeElement.matches(\'.blk[data-t="code"]\')&&r.top>=s.top&&r.bottom<=s.bottom})()',
            );
            act("eval", "--expression", "window.captureNavigationFrame()");
            act("keypress", "--key", "Enter");
          }
          act("wait", "--selector", ".cm-content");
          entry.stages.push({ stage: "editor ready", ...snapshot() });
          act("type", "--input", "X");
          act("wait", "--fn", "window.probeRaw.includes('X// Keep every observation.')");
          entry.pendingFrameYielded = !releaseFrame();
          entry.afterPendingFrame = snapshot();
          entry.caretAndSource =
            read("window.probeRaw") ===
            sample.replace("// Keep every observation.", "X// Keep every observation.");
          const firstCaret = read("window.probeCode()");
          const immediate = entry.afterPendingFrame,
            immediateViewport = immediate.ancestors.find((n) => n.class === "cm-scroller").rect;
          entry.immediateBounds = [immediateViewport, immediate.tools].every(
            (r) =>
              r.top >= immediate.scroll.top &&
              r.bottom <= immediate.scroll.bottom &&
              r.left >= 0 &&
              r.right <= width,
          );
          entry.firstCaretPreserved =
            firstCaret.head === 1 &&
            firstCaret.hasFocus &&
            firstCaret.coords.left >= immediateViewport.left &&
            firstCaret.coords.right <= immediateViewport.right &&
            firstCaret.coords.top >= immediateViewport.top &&
            firstCaret.coords.bottom <= immediateViewport.bottom;
          for (const delay of [50, 250]) {
            await new Promise((resolve) => setTimeout(resolve, delay));
            entry.stages.push({ stage: `after ${delay}ms`, ...snapshot() });
          }
          const final = entry.stages.at(-1);
          const scroller = final.ancestors.find((n) => n.class === "cm-scroller");
          entry.bounds = [scroller?.rect, final.tools].every(
            (r) =>
              r &&
              r.top >= final.scroll.top &&
              r.bottom <= final.scroll.bottom &&
              r.left >= 0 &&
              r.right <= width,
          );
          entry.intrinsicCodeContained =
            scroller?.overflow === "auto" &&
            read(
              'document.documentElement.scrollWidth===innerWidth && document.querySelector(".scroll").scrollWidth===document.querySelector(".scroll").clientWidth',
            );
          act("keypress", "--key", "ArrowDown");
          act("keypress", "--key", "End");
          act("wait", "--fn", "document.querySelector('.cm-scroller').scrollLeft>0");
          const right = read("document.querySelector('.cm-scroller').scrollLeft");
          entry.keyboardScroll = { right };
          act("keypress", "--key", "Home");
          act("wait", "--fn", `document.querySelector('.cm-scroller').scrollLeft<${right}`);
          const left = read("document.querySelector('.cm-scroller').scrollLeft");
          const first = read("window.probeCode()");
          entry.keyboardScroll = {
            right,
            left,
            first,
            passed: right > left && first.head === "X// Keep every observation.\n".length,
          };
          act("keypress", "--key", "End");
          act("type", "--input", "Z");
          act("wait", "--fn", "window.probeRaw.includes(';Z')");
          const cursor = read("window.probeCode()"),
            viewport = read(
              "(()=>{const r=document.querySelector('.cm-scroller').getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,scrollLeft:document.querySelector('.cm-scroller').scrollLeft}})()",
            );
          entry.lastColumn = {
            cursor,
            viewport,
            passed:
              viewport.scrollLeft > 0 &&
              cursor.coords.left >= viewport.left &&
              cursor.coords.right <= viewport.right &&
              cursor.coords.top >= viewport.top &&
              cursor.coords.bottom <= viewport.bottom,
          };
          entry.exactLongCode =
            read("window.probeRaw") ===
            sample
              .replace("// Keep every observation.", "X// Keep every observation.")
              .replace(codeLine, codeLine + "Z");
          // Negative control retains the unguarded old behavior, proving that the
          // test geometry can detect the product race rather than cropping it out.
          act(
            "eval",
            "--expression",
            "new Promise(resolve=>requestAnimationFrame(()=>{document.querySelector('.scroll').scrollTop=0;resolve(true)}))",
          );
          entry.lateNavigationReset = snapshot();
          if (width === 390)
            entry.lateResetReproducesHiddenCode =
              entry.lateNavigationReset.content.top >= entry.lateNavigationReset.scroll.bottom;
          entry.capture = act("screenshot");
        }
    report.passed = report.cases.every(
      (c) =>
        c.normalReset &&
        c.staleNoteIgnored &&
        c.staleEpochIgnored &&
        c.staleDomIgnored &&
        c.pendingFrameYielded &&
        c.immediateBounds &&
        c.firstCaretPreserved &&
        (c.activation !== "keyboard" || (c.keyboardRowResetSkipped && c.keyboardRowVisible)) &&
        c.bounds &&
        c.intrinsicCodeContained &&
        c.caretAndSource &&
        c.keyboardScroll.passed &&
        c.lastColumn.passed &&
        c.exactLongCode &&
        (c.width !== 390 || c.lateResetReproducesHiddenCode),
    );
    console.log(
      JSON.stringify(
        report.cases.map((c) => ({
          theme: c.theme,
          bounds: c.bounds,
          stages: c.stages.map((s) => ({
            stage: s.stage,
            scroll: s.scroll,
            content: s.content,
            tools: s.tools,
          })),
        })),
        null,
        2,
      ),
    );
  } catch (error) {
    report.failure = error.message;
    report.requests = requests;
    if (page) {
      report.console = act("console", "--limit", "20");
      report.body = read("document.documentElement.outerHTML");
      report.location = read("location.href");
      report.errors = read("window.fixtureErrors");
      report.raw = read("window.probeRaw");
      report.code = read("window.probeCode?.()");
    }
    throw error;
  } finally {
    if (page) command(["tab", "close", "--page", page]);
    if (profile) command(["tab", "profile", "delete", "--profile", profile]);
    child.kill();
    await once(child, "exit");
    writeFileSync(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  }
  assert.ok(report.passed, "Code content and controls must be inside nested scroll bounds");
}
