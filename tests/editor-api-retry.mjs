import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const canonical = "Access changed; retry request";
for (const file of ["editor-browser.mjs", "block-craft-browser.mjs"]) {
  // Exercise each actual acceptance helper without starting a fixture/browser.
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("function isAuthorizedReadRetry("), source.indexOf("async function open("));
  function harness(responses) {
    let calls = 0;
    const report = {};
    const context = vm.createContext({
      URL, Buffer, Error, JSON, report, origin: new URL("https://127.0.0.1"),
      ca: "synthetic", cookie: "", csrf: "", captureDatabaseWaits() {},
      setTimeout(callback) { callback(); },
      https: { request(_url, _options, callback) {
        const response = responses[Math.min(calls++, responses.length - 1)];
        const request = new EventEmitter();
        request.setTimeout = () => {};
        request.end = () => {
          const incoming = new EventEmitter();
          incoming.statusCode = response.status;
          incoming.headers = {};
          callback(incoming);
          incoming.emit("data", response.text);
          incoming.emit("end");
        };
        return request;
      } },
    });
    vm.runInContext(helper, context);
    return { api: context.api, calls: () => calls, report };
  }
  const conflict = (detail) => ({ status: 409, text: JSON.stringify({ detail }) });
  const success = { status: 200, text: '{"ok":true}' };
  const negatives = [
    ["substring", conflict(`Unrelated conflict: ${canonical} is unavailable`)],
    ["prefix", conflict(` ${canonical}`)],
    ["suffix", conflict(`${canonical} `)],
    ["malformed JSON", { status: 409, text: `{"detail":"${canonical}"` }],
    ["different detail", conflict("Other conflict")],
    ["nested shape", conflict({ detail: canonical })],
    ["nested envelope", { status: 409, text: JSON.stringify({ error: { detail: canonical } }) }],
    ["array shape", { status: 409, text: JSON.stringify([{ detail: canonical }]) }],
    ["null shape", { status: 409, text: "null" }],
    ["different status", { status: 403, text: JSON.stringify({ detail: canonical }) }],
  ];
  for (const [label, response] of negatives) {
    test(`${file}: ${label} preserves original HTTP error without retry`, async () => {
      const h = harness([response, success]);
      await assert.rejects(h.api("GET", "/notes/synthetic"), {
        message: `Synthetic API GET /notes/synthetic: ${response.status}`,
      });
      assert.equal(h.calls(), 1);
      assert.equal(h.report.readRetries, undefined);
    });
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    test(`${file}: ${method} never retries canonical conflict`, async () => {
      const h = harness([conflict(canonical), success]);
      await assert.rejects(h.api(method, "/notes/synthetic", { body: "unchanged" }), {
        message: `Synthetic API ${method} /notes/synthetic: 409`,
      });
      assert.equal(h.calls(), 1);
    });
  }
  test(`${file}: exact canonical GET detail retries and returns success`, async () => {
    const h = harness([conflict(canonical), success]);
    assert.equal((await h.api("GET", "/notes/synthetic")).ok, true);
    assert.equal(h.calls(), 2);
    assert.equal(h.report.readRetries.length, 1);
  });
  test(`${file}: three retries exhaust with original HTTP error`, async () => {
    const h = harness([conflict(canonical)]);
    await assert.rejects(h.api("GET", "/notes/synthetic"), {
      message: "Synthetic API GET /notes/synthetic: 409",
    });
    assert.equal(h.calls(), 4);
    assert.equal(h.report.readRetries.length, 3);
  });
}
