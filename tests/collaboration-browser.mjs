/** Real browser component/IndexedDB checks with synthetic local-only bytes.
 * Run ORCA_CLI_COMMAND=/path/to/orca node tests/collaboration-browser.mjs.
 * No real app, auth, server persistence or full-stack acceptance is claimed.
 */
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
const executable = process.env.ORCA_CLI_COMMAND;
assert.ok(executable, "Set ORCA_CLI_COMMAND to the current session executable");
const report = { fixture: "isolated component; simulated C1 frames/authorization, real browser and IndexedDB", checks: [], screenshots: [], unrun: ["real C1 services/security/restart/index acceptance", "real OS IME", "rich block collaboration", "authenticated identity/lifecycle integration", "awareness"] };
const output = resolve("test-results/collaboration-c2"); mkdirSync(output, { recursive: true });
const sourcePaths = ["frontend/contracts/collaboration.ts", ...["codec", "source", "session", "socket", "outbox", "tabs"].map(name => `frontend/adapters/web/collaboration-${name}.ts`), "frontend/presentation/collaboration-binding.tsx", "frontend/presentation/collaboration-sync-status.tsx", "frontend/package.json", "frontend/package-lock.json", "scripts/check-boundaries.mjs", "tests/boundary-enforcement.mjs", "tests/collaboration-client.mjs", "tests/collaboration-browser-server.mjs", "tests/collaboration-browser.mjs"];
report.sourceHead = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
report.sourceFiles = Object.fromEntries(sourcePaths.map(path => [path, createHash("sha256").update(readFileSync(resolve(path))).digest("hex")]));
const profiles = [], pages = [];
const child = fork(new URL("./collaboration-browser-server.mjs", import.meta.url), { stdio: ["ignore", "ignore", "inherit", "ipc"] });
const [{ origin }] = await once(child, "message");
assert.equal(new URL(origin).hostname, "127.0.0.1");
function command(args) {
  const call = spawnSync(executable, ["browser", ...args, "--json"], { encoding: "utf8", timeout: 45000 });
  const result = JSON.parse(call.stdout);
  assert.ok(call.status === 0 && result.ok, result.error?.message ?? call.stderr);
  return result.result;
}
function evaluate(page, expression) { return command(["eval", "--page", page, "--expression", expression]).result; }
function read(page, expression) { return JSON.parse(evaluate(page, `JSON.stringify(${expression})`)); }
function check(name, condition) { assert.ok(condition, name); report.checks.push(name); }
function profile() {
  const id = command(["tab", "profile", "create", "--label", "C2 synthetic fixture", "--scope", "isolated"]).profile.id;
  profiles.push(id); return id;
}
function page(profileId) {
  const id = command(["tab", "create", "--profile", profileId, "--url", origin + "/"]).browserPageId;
  pages.push(id);
  command(["wait", "--page", id, "--selector", "textarea"]);
  command(["snapshot", "--page", id]);
  return id;
}
try {
  const shared = profile(), a = page(shared), b = page(profile()), tab = page(shared);
  report.browserUserAgent = read(a, "navigator.userAgent");
  const races = JSON.parse(evaluate(a, "(async()=>JSON.stringify(await fixture.offlineAuthorizationRaceChecks()))()"));
  report.authorizationRaces = races;
  for (const result of races) for (const assertion of result.checks) check(assertion.name, assertion.pass);
  const initial = read(a, "fixture.initial");
  check("two isolated browser replicas share exactly one server seed", read(a, "fixture.raw()") === read(b, "fixture.raw()"));
  for (const [target, text] of [[a, " A"], [b, " B"]]) {
    command(["focus", "--page", target, "--selector", "textarea"]);
    evaluate(target, `(()=>{const e=document.querySelector('textarea');const at=e.value.indexOf('Alpha')+5;e.setSelectionRange(at,at);})()`);
    command(["type", "--page", target, "--input", text]);
    check(`browser ${text.trim()} source binding applies typed scalar delta`, read(target, "fixture.raw()").includes("Alpha" + text));
  }
  const first = read(a, "fixture.update()"), second = read(b, "fixture.update()");
  evaluate(a, `fixture.merge(${JSON.stringify(second)})`);
  evaluate(b, `fixture.merge(${JSON.stringify(first)})`);
  const merged = read(a, "fixture.raw()");
  check("independent browser same-position edits converge", merged === read(b, "fixture.raw()"));
  check("both concurrent edits remain without overwrite", merged.includes(" A") && merged.includes(" B"));
  check("BOM frontmatter CRLF wiki and unsupported neighbors survive", merged.startsWith(initial.slice(0, initial.indexOf("Alpha"))) && merged.endsWith(initial.slice(initial.indexOf(" 👩"))));
  command(["focus", "--page", a, "--selector", "textarea"]);
  command(["keypress", "--page", a, "--key", process.platform === "darwin" ? "Meta+z" : "Control+z"]);
  const undone = read(a, "fixture.raw()");
  check("browser local undo retains concurrent remote edits", !undone.includes(" A") && undone.includes(" B"));
  evaluate(a, "fixture.disconnect()");
  check("disconnect status is offline without durable claim", read(a, "fixture.status().phase") === "offline");
  evaluate(a, "fixture.reconnect()");
  evaluate(a, "fixture.settle()");
  check("simulated catch-up and ack produce synced with index unknown", read(a, "fixture.status().phase") === "synced" && read(a, "fixture.status().indexing") === "unknown");
  command(["focus", "--page", b, "--selector", "textarea"]);
  command(["keypress", "--page", b, "--key", "ArrowLeft"]);
  const caret = read(b, "document.querySelector('textarea').selectionStart");
  evaluate(b, "fixture.remoteInsert('Prefix ')");
  const movedCaret = read(b, "document.querySelector('textarea').selectionStart");
  report.selection = { before: caret, after: movedCaret };
  check("browser relative selection follows a remote prefix through CRLF projection", movedCaret === caret + 7);
  const canonicalBeforeInvalid = read(b, "fixture.raw()");
  evaluate(b, "(()=>{const e=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'\\ud800');e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste',data:'\\ud800'}));})()");
  check("simulated invalid-scalar paste retains recovery draft without canonical mutation", read(b, "fixture.raw()") === canonicalBeforeInvalid && read(b, "fixture.status().phase") === "recovery" && read(b, "!!document.querySelector('[role=alert]')"));
  const beforeHistory = read(a, "fixture.raw()");
  evaluate(a, "document.querySelector('textarea').dispatchEvent(new InputEvent('beforeinput',{inputType:'historyUndo',bubbles:true,cancelable:true}))");
  check("native history input routes to local CRDT undo instead of stale DOM replacement", read(a, "fixture.raw()") !== beforeHistory && read(a, "fixture.raw()").includes(" B"));
  evaluate(a, "fixture.settle()");
  const idb = JSON.parse(evaluate(a, "(async()=>JSON.stringify(await fixture.offlineChecks()))()"));
  report.checks.push(...idb);
  evaluate(a, "fixture.watchInvalidation()"); evaluate(tab, "fixture.watchInvalidation()");
  evaluate(a, "fixture.revokeTabs()");
  check("cross-tab invalidation reaches both tabs without source payload", read(a, "window.invalidations") === 1 && read(tab, "window.invalidations") === 1);
  evaluate(a, "fixture.closeWatch()"); evaluate(tab, "fixture.closeWatch()");
  // Each capture uses only the exported components and existing magenta tokens.
  for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
    command(["viewport", "--page", a, "--width", String(width), "--height", "900"]);
    evaluate(a, `document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    check(`${width}/${theme} no horizontal page overflow`, read(a, "document.documentElement.scrollWidth<=window.innerWidth"));
    check(`${width}/${theme} source and accessible status labels exist`, read(a, "!!document.querySelector('textarea[aria-label]')&&document.querySelector('[role=status]').textContent.includes('indexing unknown')"));
    const colors = read(a, "[document.body,document.querySelector('textarea'),document.querySelector('[role=status]')].map(e=>{const s=getComputedStyle(e);return [s.color,s.backgroundColor]})");
    const luminance = (color) => {
      const rgb = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => { value /= 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; });
      return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
    };
    const ratios = colors.map(([foreground, background]) => { const x = luminance(foreground), y = luminance(background); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); });
    check(`${width}/${theme} component text AA contrast`, ratios.every(value => value >= 4.5));
    const capture = command(["screenshot", "--page", a]);
    const name = `${width}-${theme}.png`; copyFileSync(capture.path, resolve(output, name));
    report.screenshots.push({ file: name, sha256: createHash("sha256").update(readFileSync(resolve(output, name))).digest("hex"), textContrast: ratios });
  }
  // Composition events are simulated, never labelled real OS IME coverage.
  command(["focus", "--page", a, "--selector", "textarea"]);
  evaluate(a, "document.querySelector('textarea').dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))");
  command(["type", "--page", a, "--input", "draft"]);
  const draft = read(a, "document.querySelector('textarea').value");
  evaluate(a, "fixture.remoteInsert('Remote ')");
  evaluate(a, "document.querySelector('textarea').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))");
  check("simulated concurrent composition retains draft with explicit recovery", read(a, "document.querySelector('textarea').value") === draft && read(a, "!!document.querySelector('[role=alert]')"));
  check("unapplied composition draft never displays synced", read(a, "fixture.status().phase") === "recovery");
  evaluate(a, "fixture.remoteInsert('Another ')");
  check("later remote update cannot replace recovery draft", read(a, "document.querySelector('textarea').value") === draft);
  evaluate(a, "fixture.invalidate()");
  check("revocation clears body title undo and visible recovery draft", read(a, "fixture.raw()") === "" && read(a, "document.querySelector('textarea').value") === "" && read(a, "document.querySelector('textarea').readOnly"));
  check("invalidated session exposes no recovery export action", read(a, "fixture.status().phase") === "permission-lost");
  report.console = command(["console", "--page", a, "--limit", "50"]);
} catch (error) {
  report.failure = error.message; throw error;
} finally {
  for (const target of pages) command(["tab", "close", "--page", target]);
  for (const target of profiles) command(["tab", "profile", "delete", "--profile", target]);
  child.kill("SIGTERM");
  writeFileSync(resolve(output, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ checks: report.checks.length, failure: report.failure ?? null, output }));
}
