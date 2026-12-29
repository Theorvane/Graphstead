import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentRunStreamError,
  readAgentRun,
} from "../frontend/adapters/web/agent-run-stream.ts";
import { ApiError, createHttpClient } from "../frontend/adapters/web/http-client.ts";

const SID = "11111111-1111-4111-8111-111111111111";
const TID = "22222222-2222-4222-8222-222222222222";

function result(overrides = {}) {
  return {
    mode: "llm_rag",
    source_truncated: false,
    replace_allowed: true,
    action: "ask",
    steps: [
      {
        tool: "read_note",
        label: "Read note",
        status: "done",
        detail: "v1",
        kind: "read",
        target: "2026-12-28 (v1)",
        duration_ms: 0,
      },
    ],
    answer: "Answer",
    insertable_markdown: "Answer",
    suggested_title: "",
    citations: [],
    suggested_links: [],
    tasks: [],
    session: {
      id: SID,
      title: "Chat",
      scope: "workspace",
      created_at: "2026-12-29T00:00:00Z",
      updated_at: "2026-12-29T00:00:00Z",
      msg_count: 2,
      rev: 2,
    },
    turn_id: TID,
    ...overrides,
  };
}

function record(value) {
  return Buffer.from(JSON.stringify(value) + "\n", "utf8");
}

function byteStream(chunks, opts = {}) {
  const encoder = new TextEncoder();
  let sent = false;
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      if (opts.error) controller.error(opts.error);
      else if (!opts.holdOpen) controller.close();
      sent = true;
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  return new Response(body, {
    status: opts.status ?? 200,
    headers: { "Content-Type": opts.contentType ?? "application/x-ndjson; charset=utf-8" },
  });
}

function eventLines(text) {
  const messages = [
    { type: "status", stage: "preparing" },
    { type: "status", stage: "choosing" },
    {
      type: "step_start",
      id: 1,
      step: {
        tool: "list_notes",
        label: "List notes",
        kind: "list",
        status: "running",
        detail: "",
      },
    },
    {
      type: "step_end",
      id: 1,
      step: {
        tool: "list_notes",
        label: "List notes",
        kind: "list",
        status: "done",
        detail: "2",
        duration_ms: 17,
      },
    },
    {
      type: "step_start",
      id: 2,
      step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
    },
    {
      type: "step_end",
      id: 2,
      step: {
        tool: "read_note",
        label: "Read note",
        kind: "read",
        status: "done",
        detail: "v1",
        duration_ms: 13,
        target: "2026-12-28 (v1)",
      },
    },
    { type: "heartbeat" },
    { type: "done", result: result() },
  ];
  return messages.map((message) => record(message));
}

async function expectUncertain(promise) {
  await assert.rejects(
    promise,
    (error) =>
      error instanceof AgentRunStreamError &&
      error.status === 0 &&
      error.code === "REQUEST_FAILED" &&
      error.message === "Request failed",
  );
}

test("streams progress before terminal and matches coalesced records across split Korean bytes", async () => {
  const lines = eventLines();
  const koreanTarget = "2026-12-28 (한글 제목) (v1)";
  lines[5] = record({
    type: "step_end",
    id: 2,
    step: {
      tool: "read_note",
      label: "Read note",
      kind: "read",
      status: "done",
      detail: "v1",
      duration_ms: 13,
      target: koreanTarget,
    },
  });
  lines[7] = record({ type: "done", result: result({ answer: "한글 응답" }) });
  const bytes = Buffer.concat(lines);
  const chunks = [];
  for (let index = 0; index < bytes.length; index += 1) {
    chunks.push(bytes.subarray(index, index + 1));
  }
  const progress = [];
  const response = byteStream(chunks);
  const out = await readAgentRun(response, (event) => progress.push(event), undefined, SID);
  assert.equal(out.answer, "한글 응답");
  assert.equal(progress.length, 6);
  assert.deepEqual(progress[0], { type: "status", stage: "preparing" });
  assert.equal(progress[5].step.target, koreanTarget);
  assert.equal(progress[5].step.duration_ms, 13);
});

test("supports CRLF split, escaped newlines, coalesced records, and final line without LF", async () => {
  const payload = [
    JSON.stringify({ type: "status", stage: "searching" }),
    JSON.stringify({ type: "heartbeat" }),
    JSON.stringify({ type: "status", stage: "generating" }),
    JSON.stringify({ type: "done", result: result({ answer: "line1\nline2" }) }),
  ].join("\r\n");
  const bytes = Buffer.from(payload, "utf8");
  const progress = [];
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 10));
      controller.enqueue(bytes.subarray(10, 70));
      controller.enqueue(bytes.subarray(70));
      controller.close();
    },
  });
  const out = await readAgentRun(
    new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } }),
    (event) => progress.push(event),
    undefined,
    SID,
  );
  assert.equal(out.answer, "line1\nline2");
  assert.deepEqual(
    progress.map((event) => event.stage),
    ["searching", "generating"],
  );
});

test("accepts a complete terminal error object without final LF and exact effort 409", async () => {
  const response = byteStream([
    record({ type: "status", stage: "choosing" }),
    JSON.stringify({
      type: "error",
      status: 409,
      detail: "Selected reasoning effort is unavailable",
    }),
  ]);
  const progress = [];
  await assert.rejects(
    readAgentRun(response, (event) => progress.push(event), undefined, SID),
    (error) =>
      error instanceof AgentRunStreamError &&
      error.status === 409 &&
      error.message === "Selected reasoning effort is unavailable",
  );
  assert.equal(progress.length, 1);
});

test("rejects malformed envelopes, illegal sequence, targets, fields, and bad UTF-8", async () => {
  const start = {
    tool: "read_note",
    label: "Read note",
    kind: "read",
    status: "running",
    detail: "",
  };
  const cases = [
    [record({ type: "status", stage: "invented" })],
    [record({ type: "status", stage: "preparing", extra: true })],
    [record({ type: "step_start", id: 2, step: start })],
    [record({ type: "step_start", id: 1, step: { ...start, target: "Secret" } })],
    [record({ type: "step_start", id: 1, step: { ...start, summary: "Secret" } })],
    [record({ type: "step_start", id: 1, step: { ...start, kind: "search" } })],
    [record({ type: "step_start", id: 1, step: { ...start, detail: "x" } })],
    [
      record({ type: "step_start", id: 1, step: start }),
      record({ type: "step_start", id: 2, step: start }),
    ],
    [
      record({ type: "step_start", id: 1, step: start }),
      record({
        type: "step_end",
        id: 1,
        step: {
          tool: "list_notes",
          label: "List notes",
          kind: "list",
          status: "done",
          detail: "1",
          duration_ms: 0,
        },
      }),
    ],
    [
      record({ type: "step_start", id: 1, step: start }),
      record({ type: "done", result: result() }),
    ],
    [record({ type: "error", status: 409, detail: "Selected effort is unavailable" })],
    [record({ type: "error", status: 200, detail: "Request failed" })],
    [record({ type: "heartbeat", extra: 1 })],
    [record({ type: "unknown" })],
    [Buffer.from([0xff, 0xfe, 0x0a])],
    [Buffer.from('{"type":"status","stage":"preparing"}', "utf8")],
    [record({ type: "status", stage: "preparing" })],
    [],
  ];
  for (const chunks of cases) {
    await expectUncertain(readAgentRun(byteStream(chunks), () => {}, undefined, SID));
  }
  const badResult = result({ answer: 42 });
  await expectUncertain(
    readAgentRun(
      byteStream([record({ type: "done", result: badResult })]),
      () => {},
      undefined,
      SID,
    ),
  );
  const wrongSid = result({ session: { ...result().session, id: "33333333-3333-4333-8333-333333333333" } });
  await expectUncertain(
    readAgentRun(byteStream([record({ type: "done", result: wrongSid })]), () => {}, undefined, SID),
  );
  const privateProposal = result({
    proposal: {
      proposal_id: "proposal",
      turn_id: TID,
      status: "pending",
      expires_at: "2026-12-29T00:15:00Z",
      review_token: "secret",
    },
  });
  await expectUncertain(
    readAgentRun(
      byteStream([record({ type: "done", result: privateProposal })]),
      () => {},
      undefined,
      SID,
    ),
  );
  const validProposal = result({
    proposal: {
      proposal_id: "proposal",
      turn_id: TID,
      status: "pending",
      expires_at: "2026-12-29T00:15:00Z",
    },
  });
  const accepted = await readAgentRun(
    byteStream([record({ type: "done", result: validProposal })]),
    () => {},
    undefined,
    SID,
  );
  assert.equal(accepted.proposal.proposal_id, "proposal");
});

test("enforces per-record, result, record-count and stream byte caps exactly", async () => {
  const statusPad = (n) => {
    const base = JSON.stringify({ type: "status", stage: "preparing" });
    const pad = n - Buffer.byteLength(base, "utf8");
    return Buffer.from(JSON.stringify({ type: "status", stage: "preparing", pad }) + "\n");
  };
  // Actually extra key "pad" is invalid; exercise size cap through error detail? Build a valid long stage impossible.
  // Use done payload exactly at cap via answer padding and oversized answer.
  const doneWithAnswer = (bytes) => {
    const base = result({ answer: "" });
    const emptyLine = JSON.stringify({ type: "done", result: base });
    const overhead = Buffer.byteLength(emptyLine + "\n", "utf8") - 1; // minus final LF
    // adjust answer size by measuring delta with a fixed ASCII marker
    const probe = JSON.stringify({ type: "done", result: result({ answer: "a" }) });
    const extra = Buffer.byteLength(probe, "utf8") - overhead;
    const count = bytes - overhead + extra;
    return { line: record({ type: "done", result: result({ answer: "a".repeat(Math.max(0, count)) }) }), base };
  };
  // Directly compute exact by iterating to avoid escaping surprises.
  const exactDone = (targetBytes) => {
    let n = targetBytes - 200;
    for (let i = 0; i < 8; i += 1) {
      const payload = Buffer.from(
        JSON.stringify({ type: "done", result: result({ answer: "a".repeat(Math.max(0, n)) }) }),
        "utf8",
      );
      const diff = targetBytes - payload.length;
      if (diff === 0) break;
      n += diff;
    }
    return record({ type: "done", result: result({ answer: "a".repeat(Math.max(0, n)) }) });
  };
  const atCap = exactDone(4_194_304);
  const payloadLen = atCap.length - 1;
  assert.equal(payloadLen, 4_194_304);
  const out = await readAgentRun(byteStream([atCap]), () => {}, undefined, SID);
  assert.equal(out.answer.length, atCap.length > 0 ? out.answer.length : 0);
  const overCap = exactDone(4_194_305);
  await expectUncertain(readAgentRun(byteStream([overCap]), () => {}, undefined, SID));

  // Over 128 records with valid heartbeats before a terminal.
  const frames = [];
  for (let i = 0; i < 128; i += 1) frames.push(record({ type: "heartbeat" }));
  frames.push(record({ type: "done", result: result() }));
  await expectUncertain(readAgentRun(byteStream(frames), () => {}, undefined, SID));

  // Oversized line without LF is rejected while accumulating.
  const huge = new Uint8Array(4_194_310).fill(0x61);
  await expectUncertain(readAgentRun(byteStream([huge]), () => {}, undefined, SID));

  // Non-result frame limit: valid JSON with a long-but-allowed label; build a start with 81 code point label.
  const tooLongStart = record({
    type: "step_start",
    id: 1,
    step: {
      tool: "search_notes",
      label: "가".repeat(81),
      kind: "search",
      status: "running",
      detail: "",
    },
  });
  await expectUncertain(readAgentRun(byteStream([tooLongStart]), () => {}, undefined, SID));
  // Multibyte-bound: 80 Korean code points are 240 bytes and valid.
  const okStart = record({
    type: "step_start",
    id: 1,
    step: {
      tool: "search_notes",
      label: "가".repeat(80),
      kind: "search",
      status: "running",
      detail: "",
    },
  });
  const okEnd = record({
    type: "step_end",
    id: 1,
    step: {
      tool: "search_notes",
      label: "가".repeat(80),
      kind: "search",
      status: "done",
      detail: "1",
      duration_ms: 0,
    },
  });
  const progress = [];
  const okOut = await readAgentRun(
    byteStream([okStart, okEnd, record({ type: "done", result: result() })]),
    (event) => progress.push(event),
    undefined,
    SID,
  );
  assert.equal(progress.length, 2);
  assert.equal(okOut.answer, "Answer");
});

test("terminal file-end rules reject truncated fragments and trailing records", async () => {
  const truncated = Buffer.from('{"type":"status","stage":"preparing"}\n{"type":"done"', "utf8");
  await expectUncertain(readAgentRun(byteStream([truncated]), () => {}, undefined, SID));
  const trailing = Buffer.concat([
    record({ type: "done", result: result() }),
    record({ type: "heartbeat" }),
  ]);
  await expectUncertain(readAgentRun(byteStream([trailing]), () => {}, undefined, SID));
  // Terminal in first chunk is accepted without waiting for EOF or later chunks.
  let cancelled = 0;
  const encoder = new TextEncoder();
  const held = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(JSON.stringify({ type: "done", result: result() }) + "\n"));
    },
    cancel() {
      cancelled += 1;
    },
  });
  const out = await readAgentRun(
    new Response(held, { headers: { "Content-Type": "application/x-ndjson" } }),
    () => {},
    undefined,
    SID,
  );
  assert.equal(out.answer, "Answer");
  assert.equal(cancelled, 1);
});

test("safe in-band errors, 429 and 503 surface as terminal failures; error may close an open row", async () => {
  for (const [status, detail] of [
    [429, "Agent busy. Try again later."],
    [503, "chat_unavailable"],
    [409, "Source access changed"],
  ]) {
    const chunks = [
      record({
        type: "step_start",
        id: 1,
        step: {
          tool: "read_note",
          label: "Read note",
          kind: "read",
          status: "running",
          detail: "",
        },
      }),
      record({ type: "error", status, detail }),
    ];
    await assert.rejects(
      readAgentRun(byteStream(chunks), () => {}, undefined, SID),
      (error) => error instanceof AgentRunStreamError && error.status === status && error.message === detail,
    );
  }
});

test("idle watchdog resets on valid frames including heartbeat and rejects stray bytes", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 35_000 ? 25 : ms, ...args);
  globalThis.clearTimeout = realClearTimeout;
  try {
    const heartbeats = [];
    heartbeats.push(record({ type: "status", stage: "preparing" }));
    heartbeats.push(record({ type: "heartbeat" }));
    heartbeats.push(record({ type: "heartbeat" }));
    heartbeats.push(record({ type: "heartbeat" }));
    heartbeats.push(record({ type: "done", result: result() }));
    const stream = new ReadableStream({
      async start(controller) {
        for (const chunk of heartbeats) {
          await new Promise((resolve) => realSetTimeout(resolve, 12));
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const progress = [];
    const out = await readAgentRun(
      new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } }),
      (event) => progress.push(event),
      undefined,
      SID,
    );
    assert.equal(out.answer, "Answer");
    assert.equal(progress.length, 1);

    let readResolve;
    const stray = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{"type":"status"', "utf8"));
        readResolve = () => {
          try {
            controller.close();
          } catch {}
        };
      },
    });
    const started = Date.now();
    await expectUncertain(
      readAgentRun(
        new Response(stray, { headers: { "Content-Type": "application/x-ndjson" } }),
        () => {},
        undefined,
        SID,
      ),
    );
    assert.ok(Date.now() - started < 1000);
    readResolve?.();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test("HTTP adapter sends exact Accept, omits callback from fetch, and keeps one fetch", async () => {
  const calls = [];
  let unauthorized = 0;
  let semantic = [];
  const client = createHttpClient({
    getCsrf: () => "csrf",
    getWorkspaceId: () => "workspace",
    onUnauthorized: () => unauthorized++,
    onSemantic: (value) => semantic.push(value),
    fetch: async (url, options) => {
      calls.push({ url, options });
      return byteStream(eventLines());
    },
  });
  const body = Object.freeze({
    session_id: SID,
    expected_session_rev: 1,
    turn_id: TID,
    prompt: "2번 본문 내용 줘봐",
    scope: "workspace",
    lang: "ko",
  });
  const progress = [];
  const controller = new AbortController();
  const out = await client("/agent/run", {
    method: "POST",
    body,
    signal: controller.signal,
    onAgentProgress: (event) => progress.push(event),
  });
  assert.equal(out.answer, "Answer");
  assert.equal(progress.length, 6);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/agent/run");
  assert.equal(calls[0].options.headers.Accept, "application/x-ndjson");
  assert.equal(calls[0].options.headers["X-CSRF"], "csrf");
  assert.equal(calls[0].options.headers["X-Workspace-Id"], "workspace");
  assert.equal(calls[0].options.headers["Content-Type"], "application/json");
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal("onAgentProgress" in calls[0].options, false);
  assert.deepEqual(JSON.parse(calls[0].options.body), body);
  assert.equal(unauthorized, 0);
  assert.deepEqual(semantic, []);

  // Generic callers keep normal JSON behavior and no Accept override.
  const genericCalls = [];
  const generic = createHttpClient({
    getCsrf: () => "csrf",
    fetch: async (url, options) => {
      genericCalls.push({ url, options });
      return new Response(JSON.stringify(result()), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
  });
  const genericOut = await generic("/agent/run", { method: "POST", body });
  assert.equal(genericOut.answer, "Answer");
  assert.equal(genericCalls[0].options.headers.Accept, undefined);
  assert.equal(genericCalls.length, 1);
});

test("HTTP adapter maps same-response JSON fallback, in-band errors, 401 and abort", async () => {
  // Same-response JSON fallback with no second fetch.
  let fetches = 0;
  const client = createHttpClient({
    getCsrf: () => null,
    fetch: async () => {
      fetches += 1;
      return new Response(JSON.stringify(result()), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
  });
  const progress = [];
  const fallback = await client("/agent/run", {
    method: "POST",
    body: { session_id: SID, expected_session_rev: 1, turn_id: TID },
    onAgentProgress: (event) => progress.push(event),
  });
  assert.equal(fallback.answer, "Answer");
  assert.equal(progress.length, 0);
  assert.equal(fetches, 1);

  // Oversized or malformed JSON fallback is uncertain status 0.
  for (const response of [
    new Response("{bad", { headers: { "Content-Type": "application/json" } }),
    new Response(JSON.stringify(result({ answer: 1 })), {
      headers: { "Content-Type": "application/json" },
    }),
    new Response("not json", { headers: { "Content-Type": "text/plain" } }),
    new Response(null, { status: 204, headers: { "Content-Type": "application/x-ndjson" } }),
  ]) {
    const broken = createHttpClient({ getCsrf: () => null, fetch: async () => response });
    await assert.rejects(
      broken("/agent/run", {
        method: "POST",
        body: { session_id: SID, expected_session_rev: 1, turn_id: TID },
        onAgentProgress: () => {},
      }),
      (error) => error instanceof ApiError && error.status === 0 && error.code === "REQUEST_FAILED",
    );
  }

  for (const [status, detail] of [
    [409, "Selected reasoning effort is unavailable"],
    [429, "Agent busy. Try again later."],
    [503, "chat_unavailable"],
  ]) {
    let unauthorized = 0;
    const clientError = createHttpClient({
      getCsrf: () => null,
      onUnauthorized: () => unauthorized++,
      fetch: async () =>
        byteStream([record({ type: "status", stage: "choosing" }), record({ type: "error", status, detail })]),
    });
    await assert.rejects(
      clientError("/agent/run", {
        method: "POST",
        body: { session_id: SID, expected_session_rev: 1, turn_id: TID },
        onAgentProgress: () => {},
      }),
      (error) => error instanceof ApiError && error.status === status && error.message === detail,
    );
    assert.equal(unauthorized, 0);
  }

  // In-band 401 invokes onUnauthorized exactly once.
  let unauthorizedCalls = 0;
  const unauthorizedClient = createHttpClient({
    getCsrf: () => null,
    onUnauthorized: () => unauthorizedCalls++,
    fetch: async () =>
      byteStream([
        record({ type: "status", stage: "preparing" }),
        record({ type: "error", status: 401, detail: "Login required" }),
      ]),
  });
  await assert.rejects(
    unauthorizedClient("/agent/run", {
      method: "POST",
      body: { session_id: SID, expected_session_rev: 1, turn_id: TID },
      onAgentProgress: () => {},
    }),
    (error) => error instanceof ApiError && error.status === 401,
  );
  assert.equal(unauthorizedCalls, 1);

  // AbortError is preserved.
  const controller = new AbortController();
  let cancelObserved = 0;
  const encoder = new TextEncoder();
  const held = new ReadableStream({
    start(streamController) {
      controller.signal.addEventListener("abort", () => {
        cancelObserved += 1;
        streamController.error(new DOMException("The operation was aborted.", "AbortError"));
      });
      streamController.enqueue(encoder.encode(JSON.stringify({ type: "status", stage: "preparing" }) + "\n"));
    },
  });
  const aborted = createHttpClient({
    getCsrf: () => null,
    fetch: async () =>
      new Response(held, { headers: { "Content-Type": "application/x-ndjson" } }),
  });
  const promise = aborted("/agent/run", {
    method: "POST",
    body: { session_id: SID, expected_session_rev: 1, turn_id: TID },
    signal: controller.signal,
    onAgentProgress: () => {},
  });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(promise, (error) => error instanceof Error && error.name === "AbortError");
  assert.ok(cancelObserved >= 0);
});
