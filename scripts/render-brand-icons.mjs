// Install @resvg/resvg-js@2.6.2 in an isolated tools directory, then pass its
// absolute module path. No renderer or generated bundle enters the frontend.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const renderer = process.argv[2];
assert.ok(renderer?.startsWith("/"), "Pass an absolute @resvg/resvg-js module path");
assert.equal(require(`${renderer}/package.json`).version, "2.6.2");
const { Resvg } = require(renderer);
for (const [size, name, source] of [
  [16, "favicon-16.png", "favicon.svg"],
  [32, "favicon-32.png", "favicon.svg"],
  [180, "apple-touch-icon-180.png", "brand-icon.svg"],
  [192, "icon-192.png", "brand-icon.svg"],
  [512, "icon-512.png", "brand-icon.svg"],
]) {
  const output = new Resvg(readFileSync(`app/static/${source}`), {
    fitTo: { mode: "width", value: size },
  }).render().asPng();
  const path = `app/static/${name}`;
  if (process.argv.includes("--check")) assert.deepEqual(readFileSync(path), output);
  else writeFileSync(path, output);
  console.log(`${path}: ${size}x${size} from ${source}`);
}
