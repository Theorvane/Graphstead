import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { audit, resolveColor, systemDarkTokens, tokensFor } from "../scripts/audit-contrast.mjs";
import { PRESETS, isPreset } from "../frontend/presentation/design-system/catalog.ts";
import { contrast, formatRatio, optionFill, optionInk, toHex } from "../frontend/presentation/design-system/contrast.ts";

test("every preset passes the AA pairs in light and dark", () => {
  const results = audit();
  assert.equal(results.length, 14);
  for (const { preset, mode, rows } of results)
    assert.deepEqual(rows.filter((row) => !row.pass).map((row) => `${row.label} ${row.ratio}`), [], `${preset}/${mode}`);
});
test("Signal Magenta v2 keeps its published values", () => {
  const values = (mode) => ["--brand", "--out", "--on-out"].map((name) => toHex(resolveColor(name, tokensFor("theorvane", mode))));
  assert.deepEqual(values("light"), ["#ea1c6f", "#c8135b", "#ffffff"]);
  assert.deepEqual(values("dark"), ["#ff4d94", "#ff4d94", "#141416"]);
});
test("system dark preference matches the explicit dark mode", () => {
  const dark = tokensFor("theorvane", "dark");
  for (const [name, value] of Object.entries(systemDarkTokens())) assert.equal(dark[name], value, name);
});
test("preset previews match the shipped CSS", () => {
  for (const { id, swatches } of PRESETS)
    for (const mode of ["light", "dark"])
      assert.deepEqual(
        ["--tv-bg", "--tv-fg", "--tv-accent"].map((name) => tokensFor(id, mode)[name].toLowerCase()),
        swatches[mode],
        `${id}/${mode}`,
      );
  assert.equal(isPreset("nord"), true);
  assert.equal(isPreset("unknown"), false);
  assert.equal(isPreset(null), false);
});
test("tokens.css imports the vendored Theorvane stylesheet without duplicating --tv color blocks", () => {
  const css = readFileSync(new URL("../app/static/tokens.css", import.meta.url), "utf8");
  assert.ok(css.includes('@import "./vendor/theorvane/src/styles.css";'));
  assert.ok(!css.includes("--tv-bg:"));
  assert.ok(css.includes("--font-serif:"));
});
test("audited option mixes are the mixes the pill CSS uses", () => {
  const css = readFileSync(new URL("../app/static/workspace-patterns.css", import.meta.url), "utf8");
  for (const mix of [optionInk("x"), optionFill("x")]) assert.ok(css.includes(mix.replace("--opt-x", "--opt")), mix);
});
test("contrast follows WCAG and never rounds up", () => {
  assert.equal(contrast([0, 0, 0], [255, 255, 255]), 21);
  assert.equal(formatRatio(4.499), "4.49");
});
