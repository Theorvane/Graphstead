import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const clone = (value) => JSON.parse(JSON.stringify(value));
const ACTIVE_OPS = new Set(["sum", "avg", "populated_count"]);
const HUGE_SUM = `2${"0".repeat(308)}`;
const HUGE_AVG = "50000000000000000000.5";
const REPEAT_AVG = `1.${"3".repeat(33)}`;

const results = [];
const stats = {
  pages: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  expectedConsoleErrors: 0,
  overflowChecks: 0,
};
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (403|404|409|422|503)/;

async function waitForCondition(predicate, message = "condition", timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await predicate(), message);
}

async function scenario(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 6).join("\n  "));
  }
}

/* ----------------------- Exact decimal fixture arithmetic ------------------ */

function expandNumber(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const [mantissa, expRaw] = text.toLowerCase().split("e");
  const exp = Number(expRaw);
  const sign = mantissa.startsWith("-") ? "-" : "";
  const clean = mantissa.replace("-", "");
  const [intPart, fracPart = ""] = clean.split(".");
  const digits = `${intPart}${fracPart}`;
  const point = intPart.length + exp;
  let out;
  if (point <= 0) out = `0.${"0".repeat(-point)}${digits}`;
  else if (point >= digits.length) out = `${digits}${"0".repeat(point - digits.length)}`;
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return `${sign}${out}`;
}

function parseDecimal(text) {
  const clean = String(text);
  const negative = clean.startsWith("-");
  const body = negative ? clean.slice(1) : clean;
  const dot = body.indexOf(".");
  const intPart = dot >= 0 ? body.slice(0, dot) : body;
  const fracPart = dot >= 0 ? body.slice(dot + 1) : "";
  const digits = BigInt(`${intPart || "0"}${fracPart}`);
  return { value: negative ? -digits : digits, scale: fracPart.length };
}

function canonicalScaled(scaled, scale) {
  if (scaled === 0n) return "0";
  const negative = scaled < 0n;
  let digits = (negative ? -scaled : scaled).toString();
  if (scale <= 0) {
    digits += "0".repeat(-scale);
  } else {
    if (digits.length <= scale) digits = `${"0".repeat(scale - digits.length + 1)}${digits}`;
    const point = digits.length - scale;
    const fraction = digits.slice(point).replace(/0+$/, "");
    digits = `${digits.slice(0, point)}${fraction ? `.${fraction}` : ""}`;
  }
  return `${negative ? "-" : ""}${digits}`;
}

function decimalSum(numbers) {
  const parsed = numbers.map((value) => parseDecimal(expandNumber(value)));
  const scale = Math.max(0, ...parsed.map((item) => item.scale));
  let total = 0n;
  for (const item of parsed) {
    total += item.value * 10n ** BigInt(scale - item.scale);
  }
  return canonicalScaled(total, scale);
}

function roundHalfEven(numerator, denominator) {
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (
    remainder * 2n > denominator ||
    (remainder * 2n === denominator && quotient % 2n === 1n)
  ) {
    quotient += 1n;
  }
  return quotient;
}

function decimalAverage(numbers, count) {
  const total = parseDecimal(decimalSum(numbers));
  if (total.value === 0n) return "0";
  const sign = total.value < 0n ? -1n : 1n;
  let numerator = total.value < 0n ? -total.value : total.value;
  let denominator = BigInt(count) * 10n ** BigInt(total.scale);
  let x = numerator;
  let y = denominator;
  while (y) [x, y] = [y, x % y];
  numerator /= x;
  denominator /= x;
  let twos = 0;
  let fives = 0;
  let rest = denominator;
  while (rest % 2n === 0n) {
    rest /= 2n;
    twos += 1;
  }
  while (rest % 5n === 0n) {
    rest /= 5n;
    fives += 1;
  }
  if (rest === 1n) {
    const scale = Math.max(twos, fives);
    const scaled =
      numerator * 2n ** BigInt(scale - twos) * 5n ** BigInt(scale - fives);
    return canonicalScaled(sign * scaled, scale);
  }
  const integerPart = numerator / denominator;
  let scale;
  if (integerPart > 0n) {
    scale = Math.max(0, 34 - integerPart.toString().length);
  } else {
    let leadingZeros = 0;
    let probe = numerator * 10n;
    while (probe < denominator) {
      probe *= 10n;
      leadingZeros += 1;
    }
    scale = leadingZeros + 34;
  }
  const scaled = roundHalfEven(numerator * 10n ** BigInt(scale), denominator);
  return canonicalScaled(sign * scaled, scale);
}

/* ------------------------- Summary fixture wrapper ------------------------- */

function validateSummarySpecs(raw, col) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error("Invalid summaries");
  const props = new Map(col.properties.map((prop) => [prop.id, prop]));
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid summary");
    }
    if (Object.keys(item).some((key) => key !== "property_id" && key !== "op")) {
      throw new Error("Invalid summary");
    }
    const pid = item.property_id;
    const op = item.op;
    if (typeof pid !== "string" || !props.has(pid)) throw new Error("Unknown summary property");
    if (props.get(pid).type !== "number") throw new Error("Summary property must be numeric");
    if (op !== "none" && !ACTIVE_OPS.has(op)) throw new Error("Invalid summary operation");
    const key = `${pid}:${op}`;
    if (seen.has(key)) throw new Error("Duplicate summary");
    seen.add(key);
    if (op !== "none") out.push({ property_id: pid, op });
  }
  return out;
}

function normalizeViewSummaryMap(views, col) {
  const map = {};
  for (const view of views) {
    if (!view || typeof view !== "object") throw new Error("Invalid view");
    const clean = validateSummarySpecs(view.summaries, col) ?? [];
    const seen = new Set();
    for (const spec of clean) {
      if (seen.has(spec.property_id)) throw new Error("Duplicate summary property");
      seen.add(spec.property_id);
    }
    map[view.id] = clean;
  }
  return map;
}

function effectiveValues(base, col, item) {
  const out = {};
  if (item.note_id) {
    const entry = base.noteProps.get(item.note_id);
    const values = entry?.properties ?? {};
    for (const prop of col.properties) {
      if (Object.prototype.hasOwnProperty.call(values, prop.id)) {
        out[prop.id] = clone(values[prop.id]);
      }
    }
    return out;
  }
  for (const prop of col.properties) {
    if (Object.prototype.hasOwnProperty.call(item.values, prop.id)) {
      out[prop.id] = clone(item.values[prop.id]);
    }
  }
  return out;
}

function fieldValue(base, col, item, ref) {
  if (ref.kind === "builtin") {
    if (ref.name === "title") {
      const note = item.note_id ? base.notes.get(item.note_id) : null;
      return note && !note.deleted && !note.restricted ? note.title : item.title;
    }
    if (ref.name === "created") return item.created.slice(0, 10);
    if (ref.name === "updated") return item.updated.slice(0, 10);
    if (ref.name === "position") return col.items.findIndex((row) => row.id === item.id);
    return undefined;
  }
  return effectiveValues(base, col, item)[ref.id];
}

function fieldType(col, ref) {
  if (ref.kind === "builtin") return ref.name;
  return col.properties.find((prop) => prop.id === ref.id)?.type ?? "text";
}

function clauseMatches(base, col, item, clause) {
  const value = fieldValue(base, col, item, clause.field);
  const type = fieldType(col, clause.field);
  const text =
    value === undefined || value === null
      ? ""
      : Array.isArray(value)
        ? value.join(", ")
        : String(value);
  const cmp = () => (type === "number" || type === "position" ? Number(value) : text);
  switch (clause.op) {
    case "is_empty":
      return (
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    case "is_not_empty":
      return !(
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
    case "contains":
      return text.toLowerCase().includes(String(clause.value).toLowerCase());
    case "equals":
      return typeof value === "boolean"
        ? value === clause.value
        : cmp() ===
            (type === "number" || type === "position"
              ? Number(clause.value)
              : String(clause.value));
    case "not_equals":
      return typeof value === "boolean"
        ? value !== clause.value
        : cmp() !==
            (type === "number" || type === "position"
              ? Number(clause.value)
              : String(clause.value));
    case "in":
      return Array.isArray(clause.value) && clause.value.includes(String(value));
    default:
      return true;
  }
}

function groupKeyFor(base, col, item, groupBy) {
  const prop = col.properties.find((entry) => entry.id === groupBy);
  if (!prop) return null;
  const value = effectiveValues(base, col, item)[groupBy];
  if (prop.type === "checkbox") return typeof value === "boolean" ? value : null;
  return typeof value === "string" ? value : null;
}

function createSummaryFixture(options = {}) {
  const base = createCollectionFixture(options);
  const summaryPrefs = new Map();
  if (options.initialSum) summaryPrefs.set("c1:view-table", [{ property_id: "points", op: "sum" }]);
  const summaryQueries = [];
  const workspaceHeaders = new Set();
  const controls = base.controls;
  controls.rejectNextQueryStatus = null;
  controls.rejectNextCollectionGetStatus = null;
  const overrides = new Map(
    Object.entries({
      "precise:sum": { value: "1000000000000000.01", populated_count: 2 },
      "precise:avg": { value: "500000000000000.005", populated_count: 2 },
      "precise:populated_count": { value: 2, populated_count: 2 },
      "huge:sum": { value: HUGE_SUM, populated_count: 2 },
      "huge:avg": { value: HUGE_AVG, populated_count: 2 },
      "huge:populated_count": { value: 2, populated_count: 2 },
      "repeat:sum": { value: "4", populated_count: 3 },
      "repeat:avg": { value: REPEAT_AVG, populated_count: 3 },
      "repeat:populated_count": { value: 3, populated_count: 3 },
      ...(options.summaryOverrides ?? {}),
    }),
  );

  const c1 = base.col("c1");
  const extraProperties = [
    { id: "precise", name: "Precise", type: "number" },
    { id: "huge", name: "Huge", type: "number" },
    { id: "repeat", name: "Repeating", type: "number" },
  ];
  for (const prop of extraProperties) {
    c1.properties.push(prop);
    base.globalProps.set(prop.id, { ...prop, rev: 1 });
  }
  if (options.koProps) {
    const koNames = { precise: "정밀", huge: "거대", repeat: "반복", points: "점수" };
    for (const prop of c1.properties) {
      if (koNames[prop.id]) prop.name = koNames[prop.id];
    }
  }
  if (options.extraRows) {
    for (let i = 1; i <= options.extraRows; i += 1) {
      c1.items.push({
        id: `extra-${i}`,
        title: `Extra row ${i}`,
        icon: "",
        cover: "",
        note_id: null,
        values: { points: 1, status: "Todo" },
        rev: 1,
        created: `2026-01-02T00:00:${String(i % 60).padStart(2, "0")}Z`,
        updated: "2026-01-02T00:00:00Z",
      });
    }
  }
  if (options.c1Views) {
    c1.views = clone(options.c1Views);
    c1.default_view_id = options.c1DefaultViewId ?? null;
    for (const view of options.c1Views) {
      if (Array.isArray(view.summaries)) {
        summaryPrefs.set(`c1:${view.id}`, clone(view.summaries));
      }
    }
  }
  base.collections.set("beta-col", {
    id: "beta-col",
    workspace_id: "w2",
    name: "Beta roadmap",
    icon: "i:table",
    description: "",
    properties: [{ id: "points", name: "Points", type: "number" }],
    views: [
      {
        id: "beta-table",
        name: "Table",
        kind: "table",
        visible_properties: ["points"],
        widths: {},
        filters: [],
        filter_match: "and",
        sorts: [],
        group_by: null,
        date_property_id: null,
        summaries: [{ property_id: "points", op: "sum" }],
      },
    ],
    default_view_id: "beta-table",
    fallback_view_kind: "table",
    rev: 1,
    content_rev: 1,
    created: "2026-01-01T00:00:00Z",
    updated: "2026-01-01T00:00:00Z",
    items: [
      {
        id: "beta-row",
        title: "Beta row",
        icon: "",
        cover: "",
        note_id: null,
        values: { points: 42 },
        rev: 1,
        created: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
      },
    ],
  });

  function readable(item) {
    if (!item.note_id) return true;
    const note = base.notes.get(item.note_id);
    return Boolean(note && !note.deleted && !note.restricted);
  }

  function summaryEntry(col, spec, subset) {
    const values = subset
      .map((item) => effectiveValues(base, col, item)[spec.property_id])
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    const count = values.length;
    const override = overrides.get(`${spec.property_id}:${spec.op}`);
    if (override) {
      return {
        property_id: spec.property_id,
        op: spec.op,
        value: override.value,
        populated_count: override.populated_count ?? count,
      };
    }
    if (spec.op === "populated_count") {
      return {
        property_id: spec.property_id,
        op: spec.op,
        value: count,
        populated_count: count,
      };
    }
    if (count === 0) {
      return { property_id: spec.property_id, op: spec.op, value: null, populated_count: 0 };
    }
    const value =
      spec.op === "sum" ? decimalSum(values) : decimalAverage(values, count);
    return { property_id: spec.property_id, op: spec.op, value, populated_count: count };
  }

  function computeSummaries(col, body, specs, groupTotals, lang) {
    const collection = base.formatCollection(col, lang === "en" ? "en" : "ko");
    const selectedView =
      body.view_id !== undefined
        ? collection.views.find((view) => view.id === body.view_id)
        : null;
    let filtersInput = body.filters;
    if (filtersInput === undefined && selectedView) filtersInput = selectedView.filters;
    const clauses = Array.isArray(filtersInput) ? filtersInput : filtersInput?.clauses ?? [];
    const match = filtersInput?.match || body.filter_match || selectedView?.filter_match || "and";
    const groupBy =
      body.group_by !== undefined ? body.group_by : selectedView?.group_by ?? null;
    let items = col.items.filter(readable);
    const q = typeof body.q === "string" ? body.q.trim().toLowerCase() : "";
    if (q) {
      items = items.filter((item) => {
        const note = item.note_id ? base.notes.get(item.note_id) : null;
        const parts = [note?.title ?? item.title];
        for (const value of Object.values(effectiveValues(base, col, item))) {
          if (value === undefined || value === null) continue;
          if (Array.isArray(value)) parts.push(...value.map(String));
          else parts.push(String(value));
        }
        return parts.join(" ").toLowerCase().includes(q);
      });
    }
    if (clauses.length > 0) {
      items = items.filter((item) =>
        match === "or"
          ? clauses.some((clause) => clauseMatches(base, col, item, clause))
          : clauses.every((clause) => clauseMatches(base, col, item, clause)),
      );
    }
    if (groupBy && Object.prototype.hasOwnProperty.call(body, "group_key")) {
      items = items.filter(
        (item) => groupKeyFor(base, col, item, groupBy) === body.group_key,
      );
    }
    return {
      filtered: specs.map((spec) => summaryEntry(col, spec, items)),
      groups:
        groupBy && groupBy !== null
          ? groupTotals.map((group) => ({
              key: group.key,
              summaries: specs.map((spec) =>
                summaryEntry(
                  col,
                  spec,
                  items.filter(
                    (item) => groupKeyFor(base, col, item, groupBy) === group.key,
                  ),
                ),
              ),
            }))
          : [],
    };
  }

  function enrichViews(views, colId) {
    return views.map((view) => {
      const key = `${colId}:${view.id}`;
      if (summaryPrefs.has(key)) return { ...view, summaries: clone(summaryPrefs.get(key)) };
      return view;
    });
  }

  async function serve(route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const headers = req.headers();
    const workspaceHeader = headers["x-workspace-id"] || "w";
    if (headers["x-workspace-id"]) workspaceHeaders.add(headers["x-workspace-id"]);
    let rawBody = null;
    if (method !== "GET" && method !== "HEAD") {
      try {
        rawBody = req.postDataJSON();
      } catch {
        rawBody = null;
      }
    }
    if (method === "GET" && path === "/api/workspaces") {
      const role = base.role || "owner";
      return route.fulfill({
        json: [
          { id: "w", role, name: "Alpha" },
          { id: "w2", role, name: "Beta" },
        ],
      });
    }
    if (method === "GET" && path === "/api/notes") {
      return base.serve({
        request: () => req,
        fulfill: async (fulfillOptions) => {
          let out = fulfillOptions;
          if ((out.status ?? 200) < 400 && Array.isArray(out.json)) {
            out = {
              ...out,
              json: out.json.filter((note) => note.workspace_id === workspaceHeader),
            };
          }
          return route.fulfill(out);
        },
      });
    }
    const queryMatch = /^\/api\/collections\/([^/]+)\/query$/.exec(path);
    if (queryMatch && method === "POST") {
      if (controls.rejectNextQueryStatus) {
        const failure = controls.rejectNextQueryStatus;
        controls.rejectNextQueryStatus = null;
        return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
      }
      const colId = decodeURIComponent(queryMatch[1]);
      const col = base.col(colId);
      if (col && rawBody) summaryQueries.push({ id: colId, body: clone(rawBody) });
      if (!col || !rawBody || !Object.prototype.hasOwnProperty.call(rawBody, "summaries")) {
        return base.serve(route);
      }
      let specs;
      try {
        specs =
          rawBody.summaries === null
            ? null
            : validateSummarySpecs(rawBody.summaries, col);
      } catch (error) {
        return route.fulfill({ status: 400, json: { detail: error.message } });
      }
      const stripped = clone(rawBody);
      delete stripped.summaries;
      const fakeReq = {
        url: () => req.url(),
        method: () => req.method(),
        postDataJSON: () => stripped,
      };
      return base.serve({
        request: () => fakeReq,
        fulfill: async (fulfillOptions) => {
          let out = fulfillOptions;
          if (
            specs !== null &&
            (out.status ?? 200) < 400 &&
            out.json &&
            Array.isArray(out.json.items)
          ) {
            const data = clone(out.json);
            data.summaries = computeSummaries(
              col,
              rawBody,
              specs,
              data.group_totals ?? [],
              rawBody.lang,
            );
            out = { ...out, json: data };
          }
          return route.fulfill(out);
        },
      });
    }

    const collectionMatch = /^\/api\/collections\/([^/]+)$/.exec(path);
    if (collectionMatch && method === "PUT" && rawBody && Array.isArray(rawBody.views)) {
      const colId = decodeURIComponent(collectionMatch[1]);
      const col = base.col(colId);
      if (col) {
        let normalized;
        try {
          normalized = normalizeViewSummaryMap(rawBody.views, col);
        } catch (error) {
          return route.fulfill({ status: 400, json: { detail: error.message } });
        }
        const fakeReq = {
          url: () => req.url(),
          method: () => req.method(),
          postDataJSON: () => rawBody,
        };
        return base.serve({
          request: () => fakeReq,
          fulfill: async (fulfillOptions) => {
            let out = fulfillOptions;
            if ((out.status ?? 200) < 400) {
              for (const [viewId, summaries] of Object.entries(normalized)) {
                summaryPrefs.set(`${colId}:${viewId}`, summaries);
              }
              if (out.json?.collection) {
                const data = clone(out.json);
                data.collection.views = enrichViews(data.collection.views ?? [], colId);
                out = { ...out, json: data };
              } else if (out.json?.id) {
                const data = clone(out.json);
                data.views = enrichViews(data.views ?? [], colId);
                out = { ...out, json: data };
              }
            }
            return route.fulfill(out);
          },
        });
      }
    }

    if (collectionMatch && method === "GET") {
      if (controls.rejectNextCollectionGetStatus) {
        const failure = controls.rejectNextCollectionGetStatus;
        controls.rejectNextCollectionGetStatus = null;
        return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
      }
      const colId = decodeURIComponent(collectionMatch[1]);
      const col = base.col(colId);
      if (col && col.workspace_id !== workspaceHeader) {
        return route.fulfill({ status: 404, json: { detail: "Collection not found" } });
      }
      return base.serve({
        request: () => req,
        fulfill: async (fulfillOptions) => {
          let out = fulfillOptions;
          if ((out.status ?? 200) < 400 && out.json?.collection) {
            const data = clone(out.json);
            data.collection.views = enrichViews(data.collection.views ?? [], colId);
            out = { ...out, json: data };
          }
          return route.fulfill(out);
        },
      });
    }

    if (path === "/api/collections" && method === "GET") {
      return base.serve({
        request: () => req,
        fulfill: async (fulfillOptions) => {
          let out = fulfillOptions;
          if ((out.status ?? 200) < 400 && Array.isArray(out.json?.collections)) {
            const data = clone(out.json);
            data.collections = data.collections
              .filter((collection) => collection.workspace_id === workspaceHeader)
              .map((collection) => ({
                ...collection,
                views: enrichViews(collection.views ?? [], collection.id),
              }));
            out = { ...out, json: data };
          }
          return route.fulfill(out);
        },
      });
    }

    return base.serve(route);
  }

  return { ...base, serve, controls, summaryQueries, workspaceHeaders };
}

/* ------------------------------ Browser helpers ---------------------------- */

const VIEW_NAMES = {
  ko: { table: "표", board: "보드", gallery: "갤러리", list: "목록" },
  en: { table: "Table", board: "Board", gallery: "Gallery", list: "List" },
};

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    lang = "en",
    theme = "light",
    fixtureOptions = {},
  } = options;
  const fixture = createSummaryFixture({ lang, ...fixtureOptions, distDir });
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch: width === 390,
  });
  const pageErrors = [];
  const consoleErrors = [];
  context.on("page", (openedPage) => {
    stats.pages += 1;
    openedPage.setDefaultTimeout(7000);
  });
  context.on("weberror", (webError) => {
    const error = webError.error();
    stats.uncaughtErrors += 1;
    pageErrors.push(error?.message ?? String(error));
  });
  context.on("console", (message) => {
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(message.text())) {
      stats.expectedConsoleErrors += 1;
      return;
    }
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(message.text());
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await context.addInitScript(
    ({ lang, theme }) => {
      if (location.origin !== "https://example.invalid") return;
      const originalFetch = window.fetch;
      window.fetch = (url, init) => {
        if (String(url).endsWith("/collections/c1/query")) window.heldSignal = init.signal;
        return originalFetch(url, init);
      };
      localStorage.setItem("graphstead-lang", lang);
      localStorage.setItem("wiki-theme", theme);
    },
    { lang, theme },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "example.invalid") return route.abort();
    return fixture.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    await fn({ page, fixture, pageErrors, consoleErrors, width, height, lang, theme, context });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "console errors");
  } finally {
    if (process.env.DEBUG_SUMMARIES && (pageErrors.length || consoleErrors.length)) {
      console.log("DEBUG pageErrors", pageErrors);
      console.log("DEBUG consoleErrors", consoleErrors);
    }
    await context.close();
  }
}

async function openCollection(page, name) {
  const toggle = page.locator("[data-sidebar-toggle=true]:visible").first();
  if (await toggle.isVisible().catch(() => false)) await toggle.click();
  const row = page.locator(".nav-collection-row:visible").filter({ hasText: name }).first();
  await row.waitFor();
  await row.click();
  await page.locator(".col-shell").waitFor();
  await page.waitForFunction(
    () => (document.querySelector(".col-count")?.textContent?.trim().length ?? 0) > 0,
  );
}

async function openRoadmapTable(page) {
  await openCollection(page, "Roadmap");
  await page.locator(".col-table").waitFor();
  await page.locator(".col-summary-row").waitFor();
  await page.waitForTimeout(260);
}

async function assertNoHorizontalOverflow(page, label) {
  stats.overflowChecks += 1;
  const over = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    main: document.querySelector("#main")?.scrollWidth ?? 0,
    mainWidth: document.querySelector("#main")?.clientWidth ?? 0,
  }));
  assert.ok(over.doc <= over.win + 1, `${label}: document overflow ${over.doc} > ${over.win}`);
  assert.ok(
    over.main <= over.mainWidth + 1,
    `${label}: main overflow ${over.main} > ${over.mainWidth}`,
  );
}

async function assertTouchTargets(page, selectors, label) {
  const items = await page.evaluate((selectors) => {
    const nodes = [
      ...new Set(selectors.flatMap((selector) => [...document.querySelectorAll(selector)])),
    ];
    return nodes
      .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0 && el.getClientRects().length)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: String(el.className || ""),
          name: el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
          width: rect.width,
          height: rect.height,
        };
      });
  }, selectors);
  assert.ok(items.length > 0, `${label}: expected visible targets for ${selectors.join(", ")}`);
  for (const item of items) {
    assert.ok(
      item.width >= 44 && item.height >= 44,
      `${label}: ${item.tag}.${item.cls} ${item.name} ${Math.round(item.width)}x${Math.round(item.height)} < 44px`,
    );
  }
  return items;
}

function footerSelect(page, propertyId) {
  return page.locator(`.col-summary-row [data-summary-select="${propertyId}"]`);
}

function footerValue(page, propertyId) {
  return page.locator(`.col-summary-row [data-summary-value="${propertyId}"]`);
}

function sheetSelect(page, propertyId) {
  return page.locator(`[data-summary-sheet-row="${propertyId}"] [data-summary-select="${propertyId}"]`);
}

function sheetValue(page, propertyId) {
  return page.locator(`[data-summary-sheet-row="${propertyId}"] [data-summary-value="${propertyId}"]`);
}

async function chooseFooterOp(page, propertyId, op) {
  const select = footerSelect(page, propertyId);
  await select.waitFor();
  await select.selectOption(op);
}

async function waitSummary(page, locator, expectedText, expectedTitle) {
  let seen = "missing";
  await waitForCondition(async () => {
    if (!(await locator.count())) {
      seen = "missing";
      return false;
    }
    const text = ((await locator.first().textContent()) ?? "").trim();
    const title = (await locator.first().getAttribute("title")) ?? "";
    seen = `text=${JSON.stringify(text)} title=${JSON.stringify(title)}`;
    return text.includes(expectedText) && (expectedTitle === undefined || title === expectedTitle);
  }, `summary expected ${JSON.stringify(expectedText)} saw ${seen}`);
}

async function holdAverage(page, fixture) {
  fixture.controls.holdNextQuery = true;
  await chooseFooterOp(page, "points", "avg");
  await waitForCondition(() => fixture.heldQueryCount() === 1, "average held");
}

async function assertNoTotals(page) {
  assert.equal(await page.locator(".col-summary-exact").count(), 0);
}

async function assertNoRowsOrTotals(page) {
  assert.equal(await page.locator(".col-table tbody tr").count(), 0);
  assert.equal(await page.locator('.col-cell[data-prop="points"] input').count(), 0);
  await assertNoTotals(page);
}

async function assertAccessLost(page) {
  await page.locator(".col-state-error .col-retry-btn").waitFor();
  await assertNoRowsOrTotals(page);
}

async function releaseAbortedAverage(page, fixture) {
  assert.equal(await page.evaluate(() => window.heldSignal?.aborted), true);
  fixture.releaseHeldQueries();
  await page.waitForTimeout(150);
  await assertNoTotals(page);
}

/* --------------------------------- Scenarios ------------------------------- */

const browser = await chromium.launch({ headless: true });
try {
  await scenario(
    "table and list footer selectors cycle None/Sum/Average/Populated count with scope and pagination invariance",
    async () => {
      await withPage(browser, { fixtureOptions: { extraRows: 55 } }, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        const scope = page.locator(".col-summary-row .col-summary-scope[data-summary-scope='filtered']");
        assert.match((await scope.textContent()) ?? "", /Filtered view \(all pages\)/);
        assert.equal(await footerSelect(page, "note").count(), 0, "non-numeric prop has no footer selector");
        assert.equal(await footerSelect(page, "points").inputValue(), "none");

        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "63");
        await waitForCondition(
          () =>
            fixture.summaryQueries.some(
              (q) =>
                q.id === "c1" &&
                q.body.summaries?.some((s) => s.property_id === "points" && s.op === "sum"),
            ),
          "sum query sent",
        );
        // Pagination never changes the filtered all-pages total.
        const pageOneValue = (await footerValue(page, "points").textContent()).trim();
        await page.getByRole("button", { name: "Next", exact: true }).click();
        await page.locator(".col-page-number").filter({ hasText: "2" }).waitFor();
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 10,
          "page 2 rendered",
        );
        await waitSummary(page, footerValue(page, "points"), "63");
        assert.equal((await footerValue(page, "points").textContent()).trim(), pageOneValue);
        assert.equal(await footerValue(page, "points").getAttribute("data-summary-scope"), "filtered");

        await page.getByRole("button", { name: "Previous", exact: true }).click();
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 50,
          "page 1 restored",
        );
        await chooseFooterOp(page, "points", "avg");
        await waitSummary(
          page,
          footerValue(page, "points"),
          "1.086206896551724137931034482758621",
        );
        await chooseFooterOp(page, "points", "populated_count");
        await waitSummary(page, footerValue(page, "points"), "58");
        await chooseFooterOp(page, "points", "none");
        await waitForCondition(
          async () => (await footerValue(page, "points").count()) === 0,
          "None removes summary value",
        );

        // List view exposes the same numeric footer controls and scope.
        await page.getByRole("tab", { name: "List", exact: true }).click();
        await page.locator(".col-list-summary").waitFor();
        assert.match(
          (await page.locator(".col-list-summary [data-summary-scope='filtered']").first().textContent()) ?? "",
          /Filtered view \(all pages\)/,
        );
        await page.locator('[data-summary-value="points"], [data-summary-select="points"]').first().waitFor();
        await page.locator('.col-list-summary [data-summary-select="points"]').selectOption("sum");
        await waitSummary(page, page.locator('.col-list-summary [data-summary-value="points"]'), "63");
      });
    },
  );

  await scenario(
    "exact canonical decimal strings render without precision loss or Infinity",
    async () => {
      await withPage(browser, {}, async ({ page }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "precise", "sum");
        await waitSummary(page, footerValue(page, "precise"), "1000000000000000.01", "1000000000000000.01");
        await chooseFooterOp(page, "precise", "avg");
        await waitSummary(page, footerValue(page, "precise"), "500000000000000.005", "500000000000000.005");
        await chooseFooterOp(page, "precise", "populated_count");
        await waitSummary(page, footerValue(page, "precise"), "2", "2");
        await chooseFooterOp(page, "precise", "none");
        await waitForCondition(
          async () => (await footerValue(page, "precise").count()) === 0,
          "precise summary cleared",
        );

        await chooseFooterOp(page, "huge", "sum");
        await waitSummary(page, footerValue(page, "huge"), "200000000000…00000000", HUGE_SUM);
        const hugeDisplay = ((await footerValue(page, "huge").textContent()) ?? "").trim();
        assert.notEqual(hugeDisplay, "Infinity");
        assert.equal(hugeDisplay.includes("Infinity"), false);
        assert.equal((await footerValue(page, "huge").getAttribute("title")).length, 309);
        await chooseFooterOp(page, "huge", "avg");
        await waitSummary(page, footerValue(page, "huge"), HUGE_AVG, HUGE_AVG);

        await chooseFooterOp(page, "repeat", "avg");
        await waitSummary(page, footerValue(page, "repeat"), REPEAT_AVG, REPEAT_AVG);
        const aria = await footerValue(page, "repeat").getAttribute("aria-label");
        assert.match(aria ?? "", /Repeating Average/);
        assert.ok((aria ?? "").includes(REPEAT_AVG), "accessible label carries exact repeating digits");
      });
    },
  );

  await scenario(
    "empty population renders dash while explicit numeric zero stays zero",
    async () => {
      await withPage(browser, {}, async ({ page }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");

        await page.locator(".col-search-toggle").click();
        const search = page.locator(".col-search-input");
        await search.fill("Delta");
        const immediateDebounceValue = (
          (await footerValue(page, "points").textContent().catch(() => "")) ?? ""
        ).trim();
        assert.notEqual(immediateDebounceValue, "8", "stale total gated during search debounce");
        await page.waitForTimeout(60);
        assert.notEqual(
          ((await footerValue(page, "points").textContent().catch(() => "")) ?? "").trim(),
          "8",
          "stale total stays gated during search debounce window",
        );
        await waitSummary(page, footerValue(page, "points"), "—");
        assert.equal(await footerValue(page, "points").getAttribute("data-summary-empty"), "true");
        assert.equal(await footerValue(page, "points").getAttribute("title"), "No values");
        await chooseFooterOp(page, "points", "populated_count");
        await waitSummary(page, footerValue(page, "points"), "0");
        assert.equal(
          await footerValue(page, "points").getAttribute("data-summary-empty"),
          "false",
          "populated count zero is an explicit count",
        );
        await chooseFooterOp(page, "points", "sum");

        await search.fill("Gamma");
        await waitSummary(page, footerValue(page, "points"), "0");
        assert.equal(
          await footerValue(page, "points").getAttribute("data-summary-empty"),
          "false",
          "explicit numeric zero is not empty",
        );
        assert.equal(await footerValue(page, "points").getAttribute("title"), "0");
        await page.locator(".col-search-close").click();
      });
    },
  );

  await scenario(
    "saved view summary preference persists across reload through view config",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        const putsBefore = fixture.mutations.filter(
          (m) => m.method === "PUT" && m.path === "/api/collections/c1",
        ).length;
        await page.locator(".col-view-tab-menu").click();
        await page.locator(".col-view-menu").getByRole("menuitem", { name: "Save view" }).click();
        await waitForCondition(
          () =>
            fixture.mutations.filter(
              (m) => m.method === "PUT" && m.path === "/api/collections/c1",
            ).length > putsBefore,
          "save view PUT",
        );
        const saved = fixture.mutations
          .filter((m) => m.method === "PUT" && m.path === "/api/collections/c1")
          .at(-1);
        const table = saved.body.views.find((view) => view.id === "view-table");
        assert.deepEqual(table.summaries, [{ property_id: "points", op: "sum" }]);

        await page.reload();
        await page.locator("#note-title").waitFor();
        await openRoadmapTable(page);
        assert.equal(await footerSelect(page, "points").inputValue(), "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
      });
    },
  );

  await scenario(
    "post-edit cell update recomputes summary live",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        const cell = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Review" })
          .locator('.col-cell[data-prop="points"] input');
        await cell.fill("7");
        await cell.press("Enter");
        await waitForCondition(
          () => fixture.item("c1", "r2").values.points === 7,
          "points edit persisted",
        );
        await waitSummary(page, footerValue(page, "points"), "10");
      });
    },
  );

  await scenario(
    "grouped board summaries display per lane and recompute after grouping change",
    async () => {
      await withPage(browser, {}, async ({ page }) => {
        await openCollection(page, "Roadmap");
        await page.getByRole("tab", { name: "Board", exact: true }).click();
        await page.locator(".col-board").waitFor();
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        await sheetSelect(page, "points").selectOption("sum");
        await waitSummary(page, sheetValue(page, "points"), "8");
        assert.match(
          (await page.locator(".col-summary-sheet [data-summary-scope='filtered']").first().textContent()) ?? "",
          /Filtered view \(all pages\)/,
        );
        await page.getByRole("button", { name: "Close summaries" }).click();
        await page.locator(".col-summary-sheet").waitFor({ state: "hidden" });

        const doing = page.locator('.col-board-col[data-lane="Doing"]');
        await waitSummary(page, doing.locator('[data-summary-value="points"]'), "5");
        assert.match((await doing.locator(".col-summary-scope[data-summary-scope='group']").first().textContent()) ?? "", /Group/);
        const done = page.locator('.col-board-col[data-lane="Done"]');
        await waitSummary(page, done.locator('[data-summary-value="points"]'), "—");
        assert.equal(await done.locator('[data-summary-value="points"]').getAttribute("data-summary-empty"), "true");

        // Grouping change to a checkbox field recomputes lane summaries.
        await page.getByRole("button", { name: "Group", exact: true }).click();
        await page.locator(".col-group-builder select").selectOption("done");
        await page.locator('.col-board-col[data-lane="__true__"]').waitFor();
        await waitSummary(
          page,
          page.locator('.col-board-col[data-lane="__true__"] [data-summary-value="points"]'),
          "5",
        );
        await waitSummary(
          page,
          page.locator('.col-board-col[data-lane="__false__"] [data-summary-value="points"]'),
          "3",
        );
        await waitSummary(
          page,
          page.locator('.col-board-col[data-lane="__null__"] [data-summary-value="points"]'),
          "—",
        );
      });
    },
  );

  await scenario(
    "stale out-of-order responses never overwrite newer filter summaries",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        await page.locator(".col-search-toggle").click();
        const search = page.locator(".col-search-input");
        fixture.controls.holdNextQuery = true;
        await search.fill("Delta");
        await waitForCondition(() => fixture.heldQueryCount() >= 1, "older query held");
        await search.fill("Gamma");
        await waitSummary(page, footerValue(page, "points"), "0");
        fixture.releaseHeldQueries();
        await new Promise((resolve) => setTimeout(resolve, 220));
        assert.equal((await footerValue(page, "points").textContent()).trim(), "0");
        await page.locator(".col-search-close").click();
      });
    },
  );

  await scenario(
    "view switch and workspace switch do not leave stale totals",
    async () => {
      const views = [
        {
          id: "view-a",
          name: "View A",
          kind: "table",
          visible_properties: ["status", "points", "note"],
          widths: {},
          filters: [],
          filter_match: "and",
          sorts: [],
          group_by: null,
          date_property_id: null,
          summaries: [{ property_id: "points", op: "sum" }],
        },
        {
          id: "view-b",
          name: "View B",
          kind: "table",
          visible_properties: ["status", "points", "note"],
          widths: {},
          filters: [],
          filter_match: "and",
          sorts: [],
          group_by: null,
          date_property_id: null,
          summaries: [{ property_id: "points", op: "avg" }],
        },
      ];
      await withPage(
        browser,
        { fixtureOptions: { c1Views: views, c1DefaultViewId: "view-a" } },
        async ({ page, fixture }) => {
          await openCollection(page, "Roadmap");
          await page.locator(".col-table").waitFor();
          await waitSummary(page, footerValue(page, "points"), "8");
          fixture.controls.holdNextQuery = true;
          await page.getByRole("tab", { name: "View B", exact: true }).click();
          await waitForCondition(() => fixture.heldQueryCount() >= 1, "view B query held");
          assert.notEqual(
            ((await page.locator('.col-summary-row [data-summary-value="points"]').textContent().catch(() => "")) ?? "").trim(),
            "8",
            "stale view A total hidden while view B loads",
          );
          fixture.releaseHeldQueries();
          await waitSummary(page, footerValue(page, "points"), "2.666666666666666666666666666666667");
          await page.locator(".col-view-tab").filter({ hasText: "View A" }).click();
          await waitSummary(page, footerValue(page, "points"), "8");

          // Switch to a different workspace while an old c1 query is held; the late c1
          // response must not paint into the new workspace collection.
          fixture.controls.holdNextQuery = true;
          await page.locator(".col-search-toggle").click();
          await page.locator(".col-search-input").fill("Delta");
          await waitForCondition(() => fixture.heldQueryCount() >= 1, "c1 held before switch");
          await page.locator(".ws-trigger").click();
          await page.locator(".ws-menu .ws-item").filter({ hasText: "Beta" }).click();
          await waitForCondition(
            async () =>
              (await page.locator(".nav-collection-row:visible").filter({ hasText: "Beta roadmap" }).count()) > 0,
            "Beta workspace collections loaded",
          );
          await openCollection(page, "Beta roadmap");
          await page.locator(".col-table").waitFor();
          await waitSummary(page, footerValue(page, "points"), "42");
          assert.equal(
            ((await page.locator(".ws-trigger-name").textContent()) ?? "").trim(),
            "Beta",
            "actual workspace switcher moved to Beta",
          );
          assert.ok(fixture.workspaceHeaders.has("w2"), "workspace-scoped requests used Beta");
          fixture.releaseHeldQueries();
          await new Promise((resolve) => setTimeout(resolve, 250));
          await waitSummary(page, footerValue(page, "points"), "42");
          assert.equal(await page.locator(".col-stale-notice").count(), 0);
        },
      );
    },
  );

  await scenario(
    "metadata 403 clears footer and open summary sheet totals until fresh query",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        await waitSummary(page, sheetValue(page, "points"), "8");
        fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await assertAccessLost(page);
        assert.notEqual((await sheetValue(page, "points").textContent()).trim(), "8");
        await page.getByRole("button", { name: "Close summaries", exact: true }).click();
        await page.locator(".col-summary-sheet").waitFor({ state: "hidden" });
        await page.locator(".col-retry-btn").click();
        await waitSummary(page, footerValue(page, "points"), "8");
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        await waitSummary(page, sheetValue(page, "points"), "8");
      });
    },
  );

  await scenario(
    "late query success after metadata 403 is ignored",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        await waitSummary(page, sheetValue(page, "points"), "8");
        fixture.controls.holdNextQuery = true;
        await sheetSelect(page, "points").selectOption("avg");
        await waitForCondition(() => fixture.heldQueryCount() >= 1, "average query held");
        fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await assertAccessLost(page);
        await releaseAbortedAverage(page, fixture);
        await assertNoRowsOrTotals(page);
      });
    },
  );

  await scenario("access loss on metadata refresh clears the open item peek", async () => {
    await withPage(browser, {}, async ({ page, fixture }) => {
      await openRoadmapTable(page);
      await chooseFooterOp(page, "points", "sum");
      await waitSummary(page, footerValue(page, "points"), "8");
      await page.locator(".col-title-link").filter({ hasText: "Review" }).first().click();
      await page.locator(".col-peek").waitFor();
      fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await assertAccessLost(page);
      await page.locator(".col-peek").waitFor({ state: "hidden" });
      await page.locator(".col-retry-btn").click();
      await waitSummary(page, footerValue(page, "points"), "8");
      assert.equal(await page.locator(".col-peek").count(), 0);
    });
  });

  await scenario("access loss on query and Retry never restores cached rows", async () => {
    await withPage(browser, {}, async ({ page, fixture }) => {
      await openRoadmapTable(page);
      await chooseFooterOp(page, "points", "sum");
      await waitSummary(page, footerValue(page, "points"), "8");
      assert.equal(await page.locator(".col-table tbody tr").count(), 5);
      fixture.controls.rejectNextQueryStatus = { status: 403, detail: "Forbidden" };
      await chooseFooterOp(page, "points", "avg");
      await assertAccessLost(page);

      const gate = Promise.withResolvers();
      await page.route("**/api/collections/c1?*", async (route) => {
        await gate.promise;
        await route.fulfill({ status: 403, json: { detail: "Forbidden" } });
      }, { times: 1 });
      await page.locator(".col-retry-btn").click();
      await page.locator(".col-state-loading").waitFor();
      await assertNoRowsOrTotals(page);
      gate.resolve();
      await assertAccessLost(page);

      fixture.controls.holdNextQuery = true;
      await page.locator(".col-retry-btn").click();
      await waitForCondition(() => fixture.heldQueryCount() === 1, "authorized query held");
      await assertNoRowsOrTotals(page);
      fixture.releaseHeldQueries();
      await waitSummary(page, footerValue(page, "points"), "2.666666666666666666666666666666667");
      assert.equal(await page.locator(".col-table tbody tr").count(), 5);
    });
  });

  for (const dialog of ["Manage properties", "Link documents"]) {
    await scenario(`access loss in ${dialog} clears rows, totals and pending averages`, async () => {
      for (const pending of [false, true]) {
        await withPage(browser, {}, async ({ page, fixture }) => {
          await openRoadmapTable(page);
          await chooseFooterOp(page, "points", "sum");
          await waitSummary(page, footerValue(page, "points"), "8");
          if (pending) await holdAverage(page, fixture);
          if (dialog === "Manage properties") {
            await page.getByRole("button", { name: "Properties", exact: true }).click();
            await page.getByRole("button", { name: dialog }).click();
            const form = page.locator(".col-add-prop-form");
            await form.getByLabel("Property name").fill("Owner");
            fixture.controls.failNextCollectionPut = { status: 403, detail: "Forbidden" };
            await form.getByRole("button", { name: "Add property" }).click();
          } else {
            await page.route("**/api/collections/c1/attach-candidates?*", (route) =>
              route.fulfill({ status: 404, json: { detail: "Collection not found" } }));
            await page.getByRole("button", { name: "More actions" }).click();
            await page.getByRole("menuitem", { name: dialog }).click();
          }
          await assertAccessLost(page);
          await page.keyboard.press("Escape");
          await page.locator(".col-prop-manager, .col-link-docs-dlg").waitFor({ state: "hidden" });
          await page.locator(".col-summary-trigger").click();
          await page.locator(".col-summary-sheet").waitFor();
          if (pending) await releaseAbortedAverage(page, fixture);
          await assertNoRowsOrTotals(page);
          await page.keyboard.press("Escape");
          await page.locator(".col-retry-btn").click();
          await waitSummary(page, footerValue(page, "points"),
            pending ? "2.666666666666666666666666666666667" : "8");
        });
      }
    });
  }

  await scenario(
    "metadata 403 cancels delayed link documents candidates",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { manyNotes: true } },
        async ({ page, fixture }) => {
          await openRoadmapTable(page);
          const gate = Promise.withResolvers();
          let held = false;
          await page.route("**/api/collections/c1/attach-candidates?*", async (route) => {
            if (held) return route.fallback();
            held = true;
            await gate.promise;
            return route.fallback();
          });
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await waitForCondition(() => held, "attach candidates held");
          fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await assertAccessLost(page);
          gate.resolve();
          await page.waitForTimeout(250);
          assert.equal(
            await page.locator(".col-link-docs-item").count(),
            0,
            "released delayed candidates never appear",
          );
          assert.match(
            (await page.locator(".col-link-docs-selection").textContent()) ?? "",
            /0 of 100 selected/,
          );
        },
      );
    },
  );

  await scenario(
    "attach submission denial clears link documents candidates and selection",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { manyNotes: true } },
        async ({ page }) => {
          await openRoadmapTable(page);
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await page.locator(".col-link-docs-item").first().waitFor();
          assert.equal(await page.locator(".col-link-docs-item").count(), 50);
          await page.getByRole("checkbox", { name: "Candidate 001" }).check();
          await page.route("**/api/collections/c1/attach-notes", (route) =>
            route.fulfill({ status: 403, json: { detail: "Forbidden" } }));
          await page.locator('.col-link-docs-form button[type="submit"]').click();
          await waitForCondition(
            async () =>
              (await page.locator(".col-link-docs-item").count()) === 0 &&
              ((await page.locator(".col-link-docs-selection").textContent()) ?? "").includes(
                "0 of 100 selected",
              ),
            "attach 403 cleared candidate rows and selection",
          );
          assert.equal(
            await page.locator('.col-link-docs-form button[type="submit"]').isDisabled(),
            true,
            "empty selection disables submit",
          );
        },
      );
    },
  );

  await scenario("guarded initial Retry waits for metadata and never queries on denial", async () => {
    await withPage(browser, { fixtureOptions: { initialSum: true } }, async ({ page, fixture }) => {
      fixture.controls.rejectNextQueryStatus = { status: 503, detail: "Unavailable" };
      await openCollection(page, "Roadmap");
      const retry = page.locator(".col-retry-btn");
      await retry.waitFor();
      fixture.controls.holdNextQuery = true;
      fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
      const denied = page.waitForResponse((res) => res.status() === 403);
      await retry.click();
      await denied;
      await retry.waitFor();
      assert.equal(fixture.heldQueryCount(), 0, "no speculative query before authorization");
      fixture.releaseHeldQueries();
      await assertNoTotals(page);
      fixture.controls.holdNextQuery = false;
      await retry.click();
      await waitSummary(page, footerValue(page, "points"), "8");
    });
  });

  await scenario("guarded title conflict reload rejects late average after denial", async () => {
    await withPage(browser, {}, async ({ page, fixture }) => {
      await openRoadmapTable(page);
      await chooseFooterOp(page, "points", "sum");
      await waitSummary(page, footerValue(page, "points"), "8");
      await holdAverage(page, fixture);
      fixture.controls.failNextCollectionPut = { status: 409, detail: "collection_changed" };
      fixture.controls.rejectNextCollectionGetStatus = { status: 403, detail: "Forbidden" };
      const title = page.locator(".col-name-input");
      await title.fill("Updated roadmap");
      await title.press("Enter");
      await assertAccessLost(page);
      await releaseAbortedAverage(page, fixture);
    });
  });

  await scenario("guarded Save view denial clears displayed and pending totals", async () => {
    for (const pending of [false, true]) {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        if (pending) await holdAverage(page, fixture);
        const gate = Promise.withResolvers();
        await page.route("**/api/collections/c1", async (route) => {
          assert.equal(route.request().method(), "PUT");
          await gate.promise;
          await route.fulfill({ status: 403, json: { detail: "Forbidden" } });
        });
        await page.locator(".col-view-tab-menu").click();
        await page.locator(".col-view-menu").getByRole("menuitem", { name: "Save view" }).click();
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        if (!pending) await waitSummary(page, sheetValue(page, "points"), "8");
        gate.resolve();
        await page.locator(".col-conflict-banner").waitFor();
        await assertAccessLost(page);
        if (pending) await releaseAbortedAverage(page, fixture);
      });
    }
  });

  for (const enabled of [false, true]) {
    await scenario(`guarded Delta search survives 422 with summaries ${enabled ? "on" : "off"}`, async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        if (enabled) {
          await chooseFooterOp(page, "points", "sum");
          await waitSummary(page, footerValue(page, "points"), "8");
        }
        fixture.controls.holdNextQuery = true;
        await page.locator(".col-search-toggle").click();
        await page.locator(".col-search-input").fill("Delta");
        await waitForCondition(() => fixture.heldQueryCount() === 1, "Delta search held");
        fixture.controls.failNextItemPut = { status: 422, detail: "Invalid value" };
        const row = page.locator(".col-table tbody tr").filter({ hasText: "Review" });
        const cell = row.locator('.col-cell[data-prop="points"] input');
        await cell.fill("7");
        await cell.press("Enter");
        await row.locator(".col-cell-retry").waitFor();
        assert.equal(await page.locator(".col-canvas").getAttribute("aria-busy"), "true");
        fixture.releaseHeldQueries();
        await page.locator('.col-canvas[aria-busy="false"]').waitFor();
        const rows = page.locator(".col-table tbody tr");
        assert.equal(await rows.count(), 1);
        assert.match(await rows.innerText(), /Legacy status row/);
        if (enabled) await waitSummary(page, footerValue(page, "points"), "—");
      });
    });
  }

  await scenario("guarded focus hides totals throughout pending metadata revalidation", async () => {
    for (const pending of [false, true]) {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        if (pending) await holdAverage(page, fixture);
        await page.locator(".col-summary-trigger").click();
        await page.locator(".col-summary-sheet").waitFor();
        if (!pending) await waitSummary(page, sheetValue(page, "points"), "8");
        const gate = Promise.withResolvers();
        await page.route("**/api/collections/c1**", async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          await gate.promise;
          await route.fulfill({ status: 403, json: { detail: "Forbidden" } });
        });
        const started = page.waitForRequest((req) =>
          req.method() === "GET" && new URL(req.url()).pathname === "/api/collections/c1");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await started;
        await assertNoTotals(page);
        if (pending) await releaseAbortedAverage(page, fixture);
        const count = fixture.summaryQueries.length;
        await sheetSelect(page, "points").selectOption("populated_count");
        await page.waitForTimeout(350);
        assert.equal(fixture.summaryQueries.length, count, "query paused during metadata check");
        await assertNoTotals(page);
        gate.resolve();
        await assertAccessLost(page);
      });
    }
  });

  await scenario(
    "rejected item edit hides totals until a fresh authorized query succeeds",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        fixture.controls.failNextItemPut = { status: 403, detail: "Forbidden" };
        const cell = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Review" })
          .locator('.col-cell[data-prop="points"] input');
        await cell.fill("7");
        await cell.press("Enter");
        await assertAccessLost(page);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitSummary(page, footerValue(page, "points"), "8");
      });
    },
  );

  await scenario(
    "dirty view reconciles deleted or retyped numeric property summaries without losing other edits",
    async () => {
      for (const variant of ["retyped", "omitted"]) {
        await withPage(browser, {}, async ({ page, fixture }) => {
          await openRoadmapTable(page);
          await page.getByRole("button", { name: "Sort", exact: true }).click();
          await page.getByRole("button", { name: "Add sort", exact: true }).click();
          await page.keyboard.press("Escape");
          await page.locator(".col-sorts-builder").waitFor({ state: "hidden" });
          await page.locator(".col-view-dirty-note").waitFor();
          await chooseFooterOp(page, "points", "sum");
          await waitSummary(page, footerValue(page, "points"), "8");
          const c1 = fixture.col("c1");
          if (variant === "retyped") {
            const prop = c1.properties.find((entry) => entry.id === "points");
            prop.type = "text";
            const def = fixture.globalProps.get("points");
            def.type = "text";
            delete def.options;
          } else {
            c1.properties = c1.properties.filter((entry) => entry.id !== "points");
            fixture.globalProps.delete("points");
          }
          c1.rev += 1;
          c1.content_rev += 1;
          const before = fixture.summaryQueries.length;
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await waitForCondition(
            () =>
              fixture.summaryQueries
                .slice(before)
                .some((query) => query.id === "c1" && !query.body.summaries),
            `${variant}: refreshed query sent without stale summaries`,
          );
          await page.waitForTimeout(120);
          assert.equal(
            await page.locator(".col-stale-notice").count(),
            0,
            `${variant}: no repeated 400 retry notice`,
          );
          assert.equal(
            fixture.summaryQueries
              .slice(before)
              .some((query) =>
                query.body.summaries?.some((spec) => spec.property_id === "points"),
              ),
            false,
            `${variant}: stale points summary never requested`,
          );
          assert.equal(await footerSelect(page, "points").count(), 0);
          assert.equal(await page.locator(".col-view-dirty-note").count(), 1);
          await page.getByRole("button", { name: "Sort", exact: true }).click();
          assert.ok(
            (await page.locator(".col-sort-row").count()) >= 1,
            `${variant}: unrelated dirty sort preserved`,
          );
        });
      }
    },
  );

  await scenario(
    "403 permission loss clears stale totals and surfaces the query error",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        fixture.controls.rejectNextQueryStatus = { status: 403, detail: "Forbidden" };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await assertAccessLost(page);
      });
    },
  );

  await scenario(
    "409 conflict hides stale totals and raises the conflict banner",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmapTable(page);
        await chooseFooterOp(page, "points", "sum");
        await waitSummary(page, footerValue(page, "points"), "8");
        fixture.controls.failNextQuery = { status: 409, detail: "collection_changed" };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator(".col-conflict-banner").waitFor();
        await page.locator(".col-stale-notice").waitFor();
        await assertNoTotals(page);
      });
    },
  );

  await scenario(
    "mobile sheet shows grouped summaries with wrapping and touch targets",
    async () => {
      const views = [
        {
          id: "view-board-saved",
          name: "Board",
          kind: "board",
          visible_properties: ["status", "points", "note", "done"],
          widths: {},
          filters: [],
          filter_match: "and",
          sorts: [],
          group_by: "status",
          date_property_id: null,
          summaries: [{ property_id: "points", op: "sum" }],
        },
      ];
      await withPage(
        browser,
        {
          width: 390,
          height: 844,
          lang: "en",
          theme: "dark",
          fixtureOptions: { c1Views: views, c1DefaultViewId: "view-board-saved" },
        },
        async ({ page, width, height }) => {
          await openCollection(page, "Roadmap");
          await page.locator(".col-board").waitFor();
          await page.locator(".col-summary-trigger").click();
          await page.locator(".col-summary-sheet").waitFor();
          await page.locator("[data-summary-sheet-groups='true']").waitFor();
          const groups = page.locator(".col-summary-group-card");
          assert.ok((await groups.count()) >= 2, "group summary cards rendered");
          const sheet = page.locator(".col-summary-sheet");
          const rect = await sheet.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return {
              left: box.left,
              right: box.right,
              top: box.top,
              bottom: box.bottom,
              width: box.width,
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
            };
          });
          assert.ok(rect.left >= -1 && rect.right <= width + 1, `sheet horizontal bounds ${JSON.stringify(rect)}`);
          assert.ok(rect.top >= 0 && rect.bottom <= height + 1, `sheet vertical bounds ${JSON.stringify(rect)}`);
          assert.ok(rect.scrollWidth <= rect.clientWidth + 1, "sheet has no horizontal overflow");
          await assertNoHorizontalOverflow(page, "390px grouped sheet");
          await assertTouchTargets(
            page,
            [".col-summary-sheet .col-summary-select", ".col-summary-sheet .col-dlg-head .btn.icon"],
            "390px grouped sheet targets",
          );
          assert.match(
            (await page.locator("[data-summary-sheet-groups='true']").textContent()) ?? "",
            /Group summaries/,
          );
        },
      );
    },
  );

  await scenario(
    "desktop and mobile light/dark EN/KO summary footer and sheet matrix have no overflow",
    async () => {
      const cases = [];
      for (const [width, height] of [
        [1440, 900],
        [390, 844],
      ]) {
        for (const lang of ["en", "ko"]) {
          for (const theme of ["light", "dark"]) {
            cases.push({ width, height, lang, theme });
          }
        }
      }
      for (const matrix of cases) {
        await withPage(
          browser,
          { ...matrix, fixtureOptions: { koProps: matrix.lang === "ko" } },
          async ({ page, width, height, lang }) => {
            const label = `${width} ${lang} ${matrix.theme}`;
            const copy =
              lang === "ko"
                ? {
                    summaries: "요약",
                    scopeFiltered: "필터된 보기(전체 페이지)",
                    close: "요약 닫기",
                    sum: "합계",
                  }
                : {
                    summaries: "Summaries",
                    scopeFiltered: "Filtered view (all pages)",
                    close: "Close summaries",
                    sum: "Sum",
                  };
            await openRoadmapTable(page);
            await assertNoHorizontalOverflow(page, `${label} table footer`);
            const trigger = page.getByRole("button", { name: copy.summaries, exact: true });
            await trigger.waitFor();
            if (width === 390) {
              await assertTouchTargets(
                page,
                [".col-summary-trigger"],
                `${label} summary trigger`,
              );
            }
            // Keyboard open -> Tab inside -> Escape must restore focus to the toolbar opener.
            await trigger.focus();
            await page.keyboard.press("Enter");
            await page.locator(".col-summary-sheet").waitFor();
            await page.keyboard.press("Tab");
            await page.keyboard.press("Escape");
            await page.locator(".col-summary-sheet").waitFor({ state: "hidden" });
            await waitForCondition(
              () =>
                page.evaluate(() =>
                  document.activeElement?.classList.contains("col-summary-trigger"),
                ),
              `${label}: Escape restored focus to Summaries trigger`,
            );
            assert.equal(
              await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
              copy.summaries,
            );
            await page.keyboard.press("Enter");
            await page.locator(".col-summary-sheet").waitFor();
            assert.match(
              (await page.locator(".col-summary-sheet [data-summary-scope='filtered']").first().textContent()) ?? "",
              new RegExp(copy.scopeFiltered.replace(/[()]/g, "\\$&")),
            );
            await assertNoHorizontalOverflow(page, `${label} sheet`);
            if (width === 390) {
              const rect = await page.locator(".col-summary-sheet").evaluate((el) => {
                const box = el.getBoundingClientRect();
                return {
                  left: box.left,
                  right: box.right,
                  top: box.top,
                  bottom: box.bottom,
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                };
              });
              assert.ok(rect.left >= -1 && rect.right <= width + 1, `${label} sheet x bounds`);
              assert.ok(rect.top >= 0 && rect.bottom <= height + 1, `${label} sheet y bounds`);
              assert.ok(rect.scrollWidth <= rect.clientWidth + 1, `${label} sheet width overflow`);
              await assertTouchTargets(
                page,
                [".col-summary-trigger", ".col-summary-sheet .col-summary-select", ".col-summary-sheet .col-dlg-head .btn.icon"],
                `${label} touch targets`,
              );
            }
            await sheetSelect(page, "points").selectOption("sum");
            await waitSummary(page, sheetValue(page, "points"), "8");
            assert.equal(await sheetSelect(page, "points").inputValue(), "sum");
            const selectedText = await page
              .locator(`[data-summary-sheet-row="points"] select option:checked`)
              .textContent();
            assert.equal((selectedText ?? "").trim(), copy.sum);
            await page.getByRole("button", { name: copy.close, exact: true }).click();
            await page.locator(".col-summary-sheet").waitFor({ state: "hidden" });
            assert.equal(await page.locator(".col-summary-sheet").count(), 0);
            await waitForCondition(
              () =>
                page.evaluate(() =>
                  document.activeElement?.classList.contains("col-summary-trigger"),
                ),
              `${label}: close restored focus to Summaries trigger`,
            );
          },
        );
      }
    },
  );
} finally {
  await browser.close();
}

const failed = results.filter((result) => !result.ok);
console.log(
  JSON.stringify(
    {
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      pages: stats.pages,
      uncaughtErrors: stats.uncaughtErrors,
      unexpectedConsoleErrors: stats.unexpectedConsoleErrors,
      expectedConsoleErrors: stats.expectedConsoleErrors,
      overflowChecks: stats.overflowChecks,
    },
    null,
    2,
  ),
);
if (failed.length) {
  for (const item of failed) console.error("FAILED:", item.name, item.error);
  process.exitCode = 1;
}
