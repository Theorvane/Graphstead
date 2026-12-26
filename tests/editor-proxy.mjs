/** Fixture-only TLS-validating loopback bridge, owned by editor-browser.mjs. */
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
const receipt = JSON.parse(readFileSync(process.argv[2], "utf8"));
const origin = new URL(receipt.origin);
assert.equal(origin.hostname, "127.0.0.1");
assert.match(receipt.project, /^graphstead-acceptance-/);
const ca = readFileSync(join(receipt.root, "secrets/tls/ca.crt"));
let proxy;
const bridge = http.createServer((request, response) => {
  if (!request.url.startsWith("/") || request.url.startsWith("//")) { response.writeHead(400).end(); return; }
  if (request.headers.origin && request.headers.origin !== proxy) { response.writeHead(403).end(); return; }
  const headers = { ...request.headers, host: origin.host,
    cookie: (request.headers.cookie || "").replaceAll("wiki-editor=", "__Host-wiki="),
    ...(request.headers.origin ? { origin: origin.origin } : {}),
  };
  const upstream = https.request(new URL(request.url, origin), { method: request.method, headers, ca }, (result) => {
    const outgoing = { ...result.headers };
    delete outgoing["strict-transport-security"];
    if (outgoing["set-cookie"]) outgoing["set-cookie"] = outgoing["set-cookie"].map((value) => value.replaceAll("__Host-wiki=", "wiki-editor=").replace(/;\s*Secure\b/gi, ""));
    response.writeHead(result.statusCode, outgoing); result.pipe(response);
  });
  upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
  request.pipe(upstream);
});
bridge.listen(0, "127.0.0.1", () => {
  proxy = `http://127.0.0.1:${bridge.address().port}`;
  process.send({ url: proxy });
});
function stop() { bridge.closeAllConnections(); bridge.close(() => process.exit(0)); }
process.on("disconnect", stop);
process.on("SIGTERM", stop);
