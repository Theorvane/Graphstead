/** WCAG AA audit of the shipped token CSS: every preset, light and dark.
 * node scripts/audit-contrast.mjs           prints the default theme and a preset summary
 * node scripts/audit-contrast.mjs --all     prints every pair for every preset
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PRESET, PRESETS } from "../frontend/presentation/design-system/catalog.ts";
import { CONTRAST_PAIRS, contrast, formatRatio, toHex } from "../frontend/presentation/design-system/contrast.ts";

const read = (name) => readFileSync(new URL(`../app/static/${name}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const declarations = (body) => Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));
/** Top-level rules only; the system-preference copies inside @media are compared separately. */
function rules(css) {
  const found = [];
  let depth = 0, start = 0, selector = "";
  for (let index = 0; index < css.length; index++) {
    if (css[index] === ";" && depth === 0) { start = index + 1; continue; }
    if (css[index] === "{" && depth++ === 0) { selector = css.slice(start, index).trim(); start = index + 1; }
    if (css[index] === "}" && --depth === 0) { found.push([selector, css.slice(start, index)]); start = index + 1; }
  }
  return found;
}
// Canonical Theorvane v2.4.0 tokens are vendored under vendor/theorvane/tokens/tokens.css
// and imported via vendor/theorvane/src/styles.css at the top of app/static/tokens.css.
const tokenRules = [...rules(read("vendor/theorvane/tokens/tokens.css")), ...rules(read("tokens.css"))];
const themeRules = rules(read("themes.css"));

export function tokensFor(preset, mode) {
  const dark = (selector) => /^(\[data-theme="dark"\],\s*\.dark|:root\[data-theme=dark\])$/.test(selector);
  const light = (selector) => selector === '[data-theme="light"]';
  const own = `:root[data-theme-preset="${preset}"][data-theme="${mode}"]`;
  const matched = [
    ...tokenRules.filter(([selector]) => selector === ":root"),
    ...(mode === "light" ? tokenRules.filter(([selector]) => light(selector)) : []),
    ...(mode === "dark" ? tokenRules.filter(([selector]) => dark(selector)) : []),
    ...themeRules.filter(([selector]) => selector === own),
  ];
  if (preset !== DEFAULT_PRESET && !themeRules.some(([selector]) => selector === own)) throw new Error(`Missing ${own}`);
  return Object.assign({}, ...matched.map(([, body]) => declarations(body)));
}
/** The dark values applied from the system preference, before data-theme is set. */
export function systemDarkTokens() {
  return Object.assign({}, ...tokenRules.filter(([selector]) => /prefers-color-scheme\s*:\s*dark/.test(selector))
    .flatMap(([, body]) => rules(body)).map(([, body]) => declarations(body)));
}
export function resolveColor(value, tokens) {
  const color = value.trim();
  if (color.startsWith("--")) {
    if (!(color in tokens)) throw new Error(`Undefined token ${color}`);
    return resolveColor(tokens[color], tokens);
  }
  const reference = /^var\((--[\w-]+)\)$/.exec(color);
  if (reference) return resolveColor(reference[1], tokens);
  const mix = /^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*(.+)\)$/.exec(color);
  if (mix) {
    const [a, b, share] = [resolveColor(mix[1], tokens), resolveColor(mix[3], tokens), Number(mix[2]) / 100];
    return a.map((channel, index) => channel * share + b[index] * (1 - share));
  }
  const hex = /^#([\da-f]{6})$/i.exec(color);
  if (!hex) throw new Error(`Unsupported color ${color}`);
  return hex[1].match(/../g).map((pair) => Number.parseInt(pair, 16));
}
export function audit() {
  return PRESETS.flatMap(({ id }) => ["light", "dark"].map((mode) => {
    const tokens = tokensFor(id, mode);
    const rows = CONTRAST_PAIRS.map((pair) => {
      const foreground = resolveColor(pair.foreground, tokens).map(Math.round);
      const background = resolveColor(pair.background, tokens).map(Math.round);
      const ratio = contrast(foreground, background);
      return { ...pair, foreground: toHex(foreground), background: toHex(background), ratio, pass: ratio >= pair.minimum };
    });
    return { preset: id, mode, rows };
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = audit(), all = process.argv.includes("--all");
  for (const { preset, mode, rows } of results) {
    if (!all && preset !== DEFAULT_PRESET) continue;
    console.log(`\n${preset} / ${mode}`);
    for (const row of rows) console.log(`${row.pass ? "pass" : "FAIL"}  ${formatRatio(row.ratio).padStart(5)}:1  >= ${row.minimum}  ${row.foreground} on ${row.background}  ${row.label}`);
  }
  console.log("\nSummary (lowest text ratio, lowest control ratio)");
  for (const { preset, mode, rows } of results) {
    const lowest = (minimum) => formatRatio(Math.min(...rows.filter((row) => row.minimum === minimum).map((row) => row.ratio)));
    console.log(`${preset.padEnd(12)} ${mode.padEnd(5)} ${rows.filter((row) => row.pass).length}/${rows.length} pass  text ${lowest(4.5)}  control ${lowest(3)}`);
  }
  const failures = results.flatMap(({ preset, mode, rows }) => rows.filter((row) => !row.pass).map((row) => `${preset}/${mode} ${row.label} ${formatRatio(row.ratio)}`));
  if (failures.length) { console.error("\n" + failures.join("\n")); process.exitCode = 1; }
}
