// Run against an Orca page showing the synthetic local app:
// node tests/theme-browser.mjs PAGE_ID > test-results/theme-browser.json
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const page = process.argv[2];
assert.ok(page, "Pass an isolated local Orca page ID or --source-only");
const orca = process.env.ORCA_CLI_COMMAND || "orca";
const run = (...args) => {
  const result = JSON.parse(execFileSync(orca, ["browser", ...args, "--json"], { encoding: "utf8" }));
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.result;
};
const tokensCss = readFileSync("app/static/tokens.css", "utf8");
assert.ok(
  tokensCss.includes('@import "./vendor/theorvane/src/styles.css";'),
  "tokens.css must import the vendored Theorvane v2.4.0 stylesheet",
);
const canonical = readFileSync("app/static/vendor/theorvane/tokens/tokens.css", "utf8");
const sourceHash = createHash("sha256").update(canonical).digest("hex");
assert.equal(sourceHash, "e78d309d2ce50635f68e32cfeb48eed333b14305e4818a30d8b76fe1e3712057");
const base = "758c41445a69c5e17016c3b1b6389f90106e4632";
const assets = execFileSync("git", ["ls-tree", "-r", "--name-only", base, "app/static", "docs/assets"], { encoding: "utf8" })
  .trim().split("\n").filter((name) => /\.(svg|png)$/.test(name));
const hashes = Object.fromEntries(assets.map((name) => {
  const bytes = readFileSync(name);
  if (name.endsWith(".svg")) {
    const original = execFileSync("git", ["show", `${base}:${name}`], { encoding: "utf8" });
    // Only the two authorized accent fills may change; all geometry/strokes,
    // tile gradients, dimensions, opacity and accessibility text stay exact.
    assert.equal(bytes.toString(), original.replaceAll("#FF6A4D", "#FF4D94").replaceAll("#F24E32", "#EA1C6F"));
  }
  return [name, createHash("sha256").update(bytes).digest("hex")];
}));
for (const [name, size] of [["favicon-16.png", 16], ["favicon-32.png", 32], ["apple-touch-icon-180.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  const bytes = readFileSync(`app/static/${name}`);
  assert.equal(bytes.readUInt32BE(16), size);
  assert.equal(bytes.readUInt32BE(20), size);
  hashes[`app/static/${name}`] = createHash("sha256").update(bytes).digest("hex");
}
if (page === "--source-only") {
  console.log(JSON.stringify({ sourceHash, assets: hashes, pass: true }, null, 2));
  process.exit(0);
}

function inspect(theme) {
  document.documentElement.dataset.theme = theme;
  const host = document.createElement("div");
  host.id = "theme-audit";
  host.style.cssText = "position:fixed;inset:0;z-index:-1;pointer-events:none";
  document.body.append(host);
  const rows = [];
  const rgb = (text) => {
    // Paint one pixel: aliases may compute to color(srgb ...) through color-mix().
    const context = document.createElement("canvas").getContext("2d");
    context.fillStyle = text;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const luminance = (text) => rgb(text).map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const value = (token) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${token})`;
    host.append(probe);
    const result = getComputedStyle(probe).color;
    probe.remove();
    return result;
  };
  const pair = (label, fg, bg, minimum) => {
    const foreground = value(fg), background = value(bg);
    const ratio = contrast(foreground, background);
    rows.push({ label, foreground, background, ratio, minimum, pass: ratio >= minimum });
  };
  for (const bg of ["--ground", "--surface", "--raised", "--hover", "--active", "--out-soft"]) {
    for (const fg of ["--ink", "--ink-2", "--out"]) pair(`${fg} on ${bg}`, fg, bg, 4.5);
    pair(`control on ${bg}`, "--line-control", bg, 3);
    pair(`focus on ${bg}`, "--focus", bg, 3);
  }
  pair("CTA", "--on-out", "--out", 4.5);
  pair("CTA hover", "--on-out", "--out-hover", 4.5);
  // The CTA has a surface-colored 2px gap before its outer focus outline.
  pair("CTA focus against gap", "--ink", "--surface", 3);
  pair("tag/pill", "--tv-accent-soft-fg", "--out-soft", 4.5);
  pair("success", "--in", "--in-soft", 4.5);
  pair("warning", "--warn", "--warn-soft", 4.5);
  pair("danger", "--danger", "--danger-soft", 4.5);
  pair("info", "--tv-info", "--tv-info-soft", 4.5);
  pair("keyword", "--ink", "--mark", 4.5);
  host.innerHTML = '<button class="btn pri">CTA</button><button class="btn pri" disabled>Disabled</button><a href="#">Link</a><span class="tag">Tag</span><div class="tree"><div aria-current="page"><div class="r">Current</div></div></div><div class="blk"><div class="milkdown"><div class="milkdown-slash-menu"><div class="menu-group"><h6>Group</h6><ul><li class="active">Slash</li></ul></div></div></div></div>';
  const selectors = [".btn.pri:not(:disabled)", ".btn:disabled", ".tag", ".tree .r", ".milkdown-slash-menu", ".milkdown-slash-menu li.active", ".milkdown-slash-menu h6", "a"];
  const computed = Object.fromEntries(selectors.map((selector) => {
    const style = getComputedStyle(host.querySelector(selector));
    return [selector, { color: style.color, background: style.backgroundColor, shadow: style.boxShadow }];
  }));
  const expected = theme === "dark" ? ["rgb(255, 77, 148)", "rgb(20, 20, 22)"] : ["rgb(200, 19, 91)", "rgb(255, 255, 255)"];
  const cta = computed[selectors[0]];
  const palettePass = cta.background === expected[0] && cta.color === expected[1] && computed.a.color === expected[0];
  const neutrals = theme === "dark"
    ? ["rgb(17, 17, 20)", "rgb(24, 24, 28)", "rgb(30, 31, 37)", "rgb(244, 244, 246)", "rgb(154, 156, 166)"]
    : ["rgb(250, 250, 250)", "rgb(255, 255, 255)", "rgb(244, 244, 246)", "rgb(20, 20, 22)", "rgb(90, 92, 102)"];
  const neutralPass = ["--ground", "--surface", "--raised", "--ink", "--ink-2"]
    .every((token, index) => value(token) === neutrals[index]);
  const disabledPass = computed[selectors[1]].background === value("--hover")
    && computed[selectors[1]].color === value("--ink-off");
  const bodyWidth = document.documentElement.scrollWidth;
  host.remove();
  return { theme, viewport: innerWidth, bodyWidth, rows, computed, palettePass, neutralPass, disabledPass, pass: palettePass && neutralPass && disabledPass && rows.every((row) => row.pass) && bodyWidth <= innerWidth };
}

const results = [];
for (const width of [1440, 390]) {
  run("viewport", "--page", page, "--width", String(width), "--height", "900", ...(width === 390 ? ["--mobile"] : []));
  for (const theme of ["light", "dark"]) {
    const result = run("eval", "--page", page, "--expression", `(${inspect.toString()})(${JSON.stringify(theme)})`);
    results.push(typeof result.result === "string" ? JSON.parse(result.result) : result.value ?? result);
  }
}
console.log(JSON.stringify({ sourceHash, assets: hashes, results }, null, 2));
assert.ok(results.every((result) => result.pass), "Computed theme matrix failed; inspect output");
