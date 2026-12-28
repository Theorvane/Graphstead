import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const canonical = "Access changed; retry request";
for (const file of ["editor-browser.mjs", "block-craft-browser.mjs", "workspace-focused-browser.mjs"]) {
  // Exercise each actual acceptance helper without starting a fixture/browser.
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const focused = file === "workspace-focused-browser.mjs";
  const helper = source.slice(source.indexOf("function isAuthorizedReadRetry("), source.indexOf(focused ? "async function until(" : "async function open("));
  const httpError = (method, status) => focused ? `Synthetic API failed ${status}` : `Synthetic API ${method} /notes/synthetic: ${status}`;
  function harness(responses) {
    let calls = 0;
    const report = {};
    const logs = [];
    const context = vm.createContext({
      URL, Buffer, Error, JSON, report, origin: new URL("https://127.0.0.1"),
      ca: "synthetic", cookie: "", csrf: "", captureDatabaseWaits() {},
      console: { log(value) { logs.push(JSON.parse(value)); } },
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
    return { api: context.api, calls: () => calls, report, logs };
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
    ["server status", { status: 503, text: JSON.stringify({ detail: canonical }) }],
  ];
  for (const [label, response] of negatives) {
    test(`${file}: ${label} preserves original HTTP error without retry`, async () => {
      const h = harness([response, success]);
      await assert.rejects(h.api("GET", "/notes/synthetic"), {
        message: httpError("GET", response.status),
      });
      assert.equal(h.calls(), 1);
      assert.equal(h.report.readRetries, undefined);
      if (focused) {
        assert.equal(h.report.canonicalGetRetryCount, 0);
        assert.equal(h.logs.at(-1).event, "canonical-get-complete");
        assert.equal(h.logs.at(-1).retryCount, 0);
        assert.equal(h.logs.at(-1).status, response.status);
      }
    });
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    test(`${file}: ${method} never retries canonical conflict`, async () => {
      const h = harness([conflict(canonical), success]);
      await assert.rejects(h.api(method, "/notes/synthetic", { body: "unchanged" }), {
        message: httpError(method, 409),
      });
      assert.equal(h.calls(), 1);
      if (focused) assert.equal(h.report.canonicalGetRetryCount, 0);
    });
  }
  test(`${file}: exact canonical GET detail retries and returns success`, async () => {
    const h = harness([conflict(canonical), success]);
    assert.equal((await h.api("GET", "/notes/synthetic")).ok, true);
    assert.equal(h.calls(), 2);
    assert.equal(h.report.readRetries.length, 1);
    if (focused) {
      assert.equal(h.report.canonicalGetRetryCount, 1);
      assert.deepEqual(h.logs.map(e => e.event), ["canonical-get-retry", "canonical-get-complete"]);
      assert.equal(h.logs.at(-1).retryCount, 1);
      assert.equal(h.logs.at(-1).outcome, "success");
    }
  });
  test(`${file}: three retries exhaust with original HTTP error`, async () => {
    const h = harness([conflict(canonical)]);
    await assert.rejects(h.api("GET", "/notes/synthetic"), {
      message: httpError("GET", 409),
    });
    assert.equal(h.calls(), 4);
    assert.equal(h.report.readRetries.length, 3);
    if (focused) {
      assert.equal(h.report.canonicalGetRetryCount, 3);
      assert.deepEqual(h.logs.filter(e => e.event === "canonical-get-retry").map(e => e.retry), [1, 2, 3]);
      assert.equal(h.logs.at(-1).retryCount, 3);
      assert.equal(h.logs.at(-1).status, 409);
      assert.equal(h.logs.at(-1).outcome, "http-error");
    }
  });
  if (focused) test(`${file}: zero retries remain explicit and query/body are not logged`, async () => {
    const h = harness([success]);
    await h.api("GET", "/search?q=private-synthetic-query", { body: "private-synthetic-body" });
    assert.equal(h.calls(), 1);
    assert.equal(h.report.canonicalGetRetryCount, 0);
    assert.equal(h.logs.at(-1).retryCount, 0);
    assert.equal(h.logs.at(-1).pathClass, "/search");
    assert.ok(!JSON.stringify(h.logs).includes("private-synthetic"));
  });
}
