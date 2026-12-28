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
    const streams = [];
    const context = vm.createContext({
      URL, Buffer, Error, report, origin: new URL("https://127.0.0.1"),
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
          streams.push({ incoming, request });
          callback(incoming);
          if (response.events) return response.events(incoming, request);
          incoming.emit("data", response.text);
          incoming.complete = true;
          incoming.readableEnded = true;
          incoming.emit("end");
          incoming.emit("close");
        };
        return request;
      } },
    });
    vm.runInContext(helper, context);
    return { api: context.api, calls: () => calls, report, logs, streams,
      evaluate: (code) => vm.runInContext(code, context) };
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
  if (focused) {
    test(`${file}: inherited canonical detail never authorizes replay`, async () => {
      const h = harness([{ status: 409, text: "{}" }, success]);
      h.evaluate(`Object.prototype.detail = ${JSON.stringify(canonical)}`);
      await assert.rejects(h.api("GET", "/notes/synthetic"), { message: httpError("GET", 409) });
      assert.equal(h.calls(), 1);
      assert.equal(h.report.canonicalGetRetryCount, 0);
      assert.equal(h.logs.length, 1);
      assert.equal(h.logs[0].retryCount, 0);
    });
    test(`${file}: own canonical detail still retries with a polluted prototype`, async () => {
      const h = harness([conflict(canonical), success]);
      h.evaluate('Object.prototype.detail = "unrelated"');
      assert.equal((await h.api("GET", "/notes/synthetic")).ok, true);
      assert.equal(h.calls(), 2);
      assert.equal(h.logs.at(-1).retryCount, 1);
    });
    for (const kind of ["error", "aborted", "close", "complete-close-without-end"]) {
      test(`${file}: ${kind} settles once without end and records terminal accounting`, { timeout: 1000 }, async () => {
        const original = Error("Synthetic interrupted response");
        const response = { status: 409, events(incoming) {
          incoming.emit("data", JSON.stringify({ detail: canonical }));
          incoming.complete = kind === "complete-close-without-end";
          incoming.readableEnded = false;
          if (kind === "error") incoming.emit("error", original);
          else incoming.emit(kind === "aborted" ? "aborted" : "close");
        } };
        const h = harness([response, success]);
        let timer;
        try {
          const promise = Promise.race([h.api("GET", "/notes/synthetic"), new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error("Helper hung after interrupted response")), 100);
          })]);
          await assert.rejects(promise, error => kind === "error" ? error === original : error.message === (kind === "aborted" ? "Synthetic API response aborted" : "Synthetic API response interrupted"));
        } finally { clearTimeout(timer); }
        const { incoming, request } = h.streams[0];
        incoming.emit("aborted");
        incoming.emit("error", Error("Late response error"));
        incoming.emit("close");
        incoming.emit("end");
        request.emit("error", Error("Late request error"));
        assert.equal(h.calls(), 1);
        assert.equal(h.report.canonicalGetRetryCount, 0);
        assert.equal(h.logs.length, 1);
        assert.equal(h.report.readRetryResults.length, 1);
        assert.equal(h.logs[0].retryCount, 0);
        assert.equal(h.logs[0].status, 409);
        assert.equal(h.logs[0].outcome, kind === "error" ? "response-error" : kind === "aborted" ? "response-aborted" : "response-interrupted");
      });
    }
    test(`${file}: successful end and retry handoff ignore later stream/request failures`, async () => {
      const h = harness([conflict(canonical), success]);
      assert.equal((await h.api("GET", "/notes/synthetic")).ok, true);
      for (const { incoming, request } of h.streams) {
        incoming.emit("aborted");
        incoming.emit("close");
        incoming.emit("error", Error("Late response error"));
        incoming.emit("end");
        request.emit("error", Error("Late request error"));
      }
      assert.equal(h.calls(), 2);
      assert.equal(h.report.canonicalGetRetryCount, 1);
      assert.equal(h.logs.length, 2);
      assert.equal(h.report.readRetryResults.length, 1);
      assert.equal(h.logs.at(-1).retryCount, 1);
      assert.equal(h.logs.at(-1).outcome, "success");
    });
    test(`${file}: interruption after one retry records that count once`, async () => {
      const h = harness([conflict(canonical), { status: 200, events(incoming) { incoming.emit("aborted"); } }]);
      let timer;
      try {
        await assert.rejects(Promise.race([h.api("GET", "/notes/synthetic"), new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Helper hung after retried response interruption")), 100);
        })]), { message: "Synthetic API response aborted" });
      } finally { clearTimeout(timer); }
      assert.equal(h.calls(), 2);
      assert.equal(h.report.canonicalGetRetryCount, 1);
      assert.equal(h.report.readRetryResults.length, 1);
      assert.equal(h.logs.at(-1).retryCount, 1);
      assert.equal(h.logs.at(-1).outcome, "response-aborted");
    });
    test(`${file}: mutation response error settles without replay or GET accounting`, async () => {
      const original = Error("Synthetic mutation response error");
      const h = harness([{ status: 409, events(incoming) { incoming.emit("error", original); } }, success]);
      await assert.rejects(h.api("PUT", "/notes/synthetic", { body: "unchanged" }), error => error === original);
      h.streams[0].incoming.emit("end");
      h.streams[0].request.emit("error", Error("Late request error"));
      assert.equal(h.calls(), 1);
      assert.equal(h.report.canonicalGetRetryCount, 0);
      assert.equal(h.report.readRetryResults, undefined);
      assert.equal(h.logs.length, 0);
    });
  }
}
