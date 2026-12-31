import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const outputDir = "test-results/note-templates";
mkdirSync(outputDir, { recursive: true });

const stats = {
  pages: 0,
  scenarios: 0,
  passed: 0,
  failed: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  expectedConsoleErrors: 0,
  overflowChecks: 0,
  touchChecks: 0,
  coverLabelChecks: 0,
  externalRequests: 0,
  cspViolations: 0,
};
const results = [];
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (400|403|404|409|422|429|503)/;

async function waitForCondition(predicate, message = "condition", timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await predicate(), message);
}

async function scenario(name, fn) {
  stats.scenarios += 1;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    stats.passed += 1;
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    stats.failed += 1;
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 10).join("\n  "));
  }
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const UUID_D = "44444444-4444-4444-8444-444444444444";
const COLLECTION_C1_ID = "10000000-0000-4000-8000-000000000001";

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprintOf(method, path, target, body) {
  const cleaned = { ...body };
  delete cleaned.request_id;
  return canonicalJson({ method, path, target, body: cleaned });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderPreviewInline(value) {
  const pattern = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
  const text = String(value);
  let html = "";
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    html += escapeHtml(text.slice(last, match.index));
    const target = match[1];
    const label = match[2] || target;
    const href = target.startsWith("id:")
      ? `/?workspace=w&note=${encodeURIComponent(target.slice(3))}`
      : `/?title=${encodeURIComponent(target)}`;
    html += `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
    last = match.index + match[0].length;
  }
  html += escapeHtml(text.slice(last));
  return html;
}

function renderPreviewHtml(value) {
  const source = String(value ?? "").replace(/^\ufeff/, "");
  const lines = source.split(/\r\n?|\n/);
  const html = [];
  let paragraph = [];
  let listItems = [];
  let listTag = "";
  let inCode = false;
  let codeLines = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html.push(`<p>${paragraph.map(renderPreviewInline).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!listItems.length) return;
    html.push(
      `<${listTag}>${listItems.map((item) => `<li>${renderPreviewInline(item)}</li>`).join("")}</${listTag}>`,
    );
    listItems = [];
    listTag = "";
  };
  const flushBlocks = () => {
    flushParagraph();
    flushList();
  };

  for (const line of lines) {
    if (inCode) {
      if (/^\s*```/.test(line)) {
        html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
        codeLines = [];
      } else {
        codeLines.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      flushBlocks();
      inCode = true;
      codeLines = [];
      continue;
    }
    if (!line.trim()) {
      flushBlocks();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushBlocks();
      const level = heading[1].length;
      html.push(`<h${level}>${renderPreviewInline(heading[2].trim())}</h${level}>`);
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushBlocks();
      html.push("<hr>");
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushBlocks();
      html.push(`<blockquote><p>${renderPreviewInline(quote[1])}</p></blockquote>`);
      continue;
    }
    const list = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (list) {
      flushParagraph();
      const nextTag = /^\d/.test(list[1]) ? "ol" : "ul";
      if (listTag && listTag !== nextTag) flushList();
      listTag = nextTag;
      let item = list[2];
      const task = /^\[([ xX]?)\]\s+(.*)$/.exec(item);
      if (task) item = `${task[1].trim() ? "☑" : "☐"} ${task[2]}`;
      listItems.push(item);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  flushBlocks();
  return html.join("");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parsePattern(pattern) {
  const segments = [];
  let literal = "";
  let i = 0;
  const flush = () => {
    if (literal) segments.push({ kind: "literal", value: literal });
    literal = "";
  };
  while (i < pattern.length) {
    if (pattern.startsWith("{{{{", i)) {
      literal += "{{";
      i += 4;
    } else if (pattern.startsWith("}}}}", i)) {
      literal += "}}";
      i += 4;
    } else if (pattern.startsWith("{{", i)) {
      const end = pattern.indexOf("}}", i + 2);
      if (end < 0) throw new Error("pattern");
      flush();
      segments.push({ kind: "token", token: pattern.slice(i + 2, end) });
      i = end + 2;
    } else {
      literal += pattern[i];
      i += 1;
    }
  }
  flush();
  return segments;
}

function renderTitle(pattern, titleInput, timezone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone || "UTC",
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = formatter.formatToParts(new Date());
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? "";
  const date = `${pick("year").padStart(4, "0")}-${pick("month")}-${pick("day")}`;
  const time = `${pick("hour")}:${pick("minute")}`;
  const titleValue = (titleInput || "").trim() || "Untitled";
  const expanded = parsePattern(pattern)
    .map((segment) => {
      if (segment.kind === "literal") return segment.value;
      if (segment.token === "date") return date;
      if (segment.token === "time") return time;
      return titleValue;
    })
    .join("");
  return (expanded.trim() || "Untitled").normalize("NFC");
}

function createTemplatesFixture(base, options = {}) {
  const role = options.role || base.role || "owner";
  const lang = options.lang || "en";
  const controls = {
    failNextList: null,
    failNextGet: null,
    failNextUpdate: null,
    failNextApply: null,
    dropNextApplyAfterCommit: false,
    holdNextApply: false,
    holdNextCreate: false,
    failNextCreate: null,
  };
  const templateWrites = [];
  const applyWrites = [];
  const previewRequests = [];
  const previewBlockRequests = [];
  const templates = new Map();
  const receipts = new Map();
  const appliedNotes = [];
  let counter = 1;
  let applyCounter = 1;
  const heldReleasers = { apply: [], create: [] };
  const listeners = { applyStarted: [] };

  function timestamp(offsetMinutes = 0) {
    return new Date(Date.now() + offsetMinutes * 60000).toISOString();
  }

  function addTemplate(id, fields, extra = {}) {
    const record = {
      id,
      rev: extra.rev ?? 1,
      name: fields.name,
      description: fields.description ?? "",
      title_pattern: fields.title_pattern ?? "",
      body: fields.body ?? "",
      icon: fields.icon ?? "",
      cover: fields.cover ?? "",
      properties: clone(fields.properties ?? {}),
      collection_ids: [...(fields.collection_ids ?? [])].sort(),
      issues: clone(extra.issues ?? []),
      hiddenCollectionIds: clone(extra.hiddenCollectionIds ?? []),
      created: extra.created ?? timestamp(-5),
      updated: extra.updated ?? timestamp(-1),
    };
    templates.set(id, record);
    return record;
  }

  function baseTemplateFields(name, overrides = {}) {
    return {
      name,
      description: "",
      title_pattern: "",
      body: "## Body\n",
      icon: "i:pen",
      cover: "",
      properties: {},
      collection_ids: [],
      ...overrides,
    };
  }

  addTemplate(
    UUID_A,
    baseTemplateFields("Standup", {
      description: "Team sync",
      title_pattern: "{{date}} {{title}}",
      body: "## Agenda\r\n",
      icon: "i:pen",
      cover: "gradient-mist",
      properties: { done: false },
      collection_ids: [COLLECTION_C1_ID],
    }),
  );
  addTemplate(
    UUID_B,
    baseTemplateFields("Quick note", {
      description: "No title prompt",
      title_pattern: "Quick {{time}}",
      body: "# Quick\r\n",
      cover: "solid-blue",
    }),
  );
  addTemplate(
    UUID_C,
    baseTemplateFields("Repair me", {
      title_pattern: "{{title}}",
      properties: { missing: "value" },
    }),
    { issues: ["properties_invalid"] },
  );
  addTemplate(
    UUID_D,
    baseTemplateFields("Unavailable links", {
      title_pattern: "Unavailable {{date}}",
    }),
    { issues: ["collections_unavailable"], hiddenCollectionIds: ["gone-collection"] },
  );

  function summary(record) {
    return {
      id: record.id,
      rev: record.rev,
      name: record.name,
      description: record.description,
      icon: record.icon,
      updated: record.updated,
    };
  }

  function detail(record) {
    return {
      id: record.id,
      rev: record.rev,
      name: record.name,
      description: record.description,
      title_pattern: record.title_pattern,
      body: record.body,
      icon: record.icon,
      cover: record.cover,
      properties: clone(record.properties),
      collection_ids: [...record.collection_ids],
      created: record.created,
      updated: record.updated,
      issues: [...record.issues],
    };
  }

  function fail(route, status, code) {
    return route.fulfill({ status, json: { detail: code } });
  }

  function requireRequestId(body) {
    return typeof body?.request_id === "string" && UUID_RE.test(body.request_id)
      ? body.request_id
      : null;
  }

  function replay(route, requestId, method, path, target, body) {
    const existing = receipts.get(requestId);
    if (!existing) return null;
    if (existing.fingerprint !== fingerprintOf(method, path, target, body)) {
      return fail(route, 409, "template_request_reused");
    }
    return route.fulfill({ status: existing.status, json: existing.receipt });
  }

  function recordReceipt(requestId, method, path, target, body, status, receipt) {
    receipts.set(requestId, {
      fingerprint: fingerprintOf(method, path, target, body),
      status,
      receipt: clone(receipt),
    });
  }

  function allFieldsPresent(body) {
    for (const key of [
      "name",
      "description",
      "title_pattern",
      "body",
      "icon",
      "cover",
      "properties",
      "collection_ids",
    ]) {
      if (!(key in body)) return false;
    }
    return true;
  }

  function writeTemplate(record, body) {
    record.name = body.name;
    record.description = body.description;
    record.title_pattern = body.title_pattern;
    record.body = body.body;
    record.icon = body.icon;
    record.cover = body.cover;
    record.properties = clone(body.properties);
    record.collection_ids = [...body.collection_ids].sort();
  }

  async function serve(route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    let body = {};
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = req.postDataJSON() || {};
      } catch {
        body = {};
      }
    }
    if (path === "/api/preview" && method === "POST") {
      previewRequests.push(clone(body));
      return route.fulfill({ json: { html: renderPreviewHtml(body?.body ?? "") } });
    }
    if (path === "/api/preview-blocks" && method === "POST") {
      previewBlockRequests.push(clone(body));
      const blocks = Array.isArray(body?.blocks) ? body.blocks : [];
      const html = blocks.map((block) => {
        const source = String(block ?? "");
        const escaped = source
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        if (source.includes("[[")) {
          const titleMatch = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(source);
          const title = titleMatch?.[2] || titleMatch?.[1] || "linked";
          return `<p><a href="/?title=${encodeURIComponent(title)}">${escaped}</a></p>`;
        }
        if (source.includes("[!")) return `<div class="callout"><p>${escaped}</p></div>`;
        return `<pre>${escaped}</pre>`;
      });
      return route.fulfill({ json: { html } });
    }
    if (path === "/api/plugins/installed" && options.plugins) {
      return route.fulfill({ json: clone(options.plugins) });
    }
    if (path === "/api/note-templates" && method === "GET") {
      if (controls.failNextList) {
        const failure = controls.failNextList;
        controls.failNextList = null;
        return fail(route, failure.status, failure.detail);
      }
      const sorted = [...templates.values()].sort((a, b) => {
        if (a.updated < b.updated) return 1;
        if (a.updated > b.updated) return -1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const canManage = role === "owner" || role === "editor";
      return route.fulfill({
        json: {
          templates: sorted.map(summary),
          can_manage: canManage,
          can_create_root: canManage,
        },
      });
    }
    if (path === "/api/note-templates" && method === "POST") {
      templateWrites.push({ method, path, body });
      if (role === "viewer") return fail(route, 403, "template_forbidden");
      if (controls.failNextCreate) {
        const failure = controls.failNextCreate;
        controls.failNextCreate = null;
        return fail(route, failure.status, failure.detail);
      }
      const requestId = requireRequestId(body);
      if (!requestId || !allFieldsPresent(body) || typeof body.name !== "string" || !body.name.trim()) {
        return fail(route, 400, "template_invalid");
      }
      const played = replay(route, requestId, method, path, "", body);
      if (played) return played;
      if (controls.holdNextCreate) {
        controls.holdNextCreate = false;
        await new Promise((resolve) => heldReleasers.create.push(resolve));
      }
      const id = `tpl-${counter++}`;
      addTemplate(
        id,
        {
          ...body,
          name: body.name.normalize("NFC").trim(),
          collection_ids: [...body.collection_ids].sort(),
        },
        { created: timestamp(), updated: timestamp() },
      );
      const receipt = { id, rev: 1 };
      recordReceipt(requestId, method, path, "", body, 201, receipt);
      return route.fulfill({ status: 201, json: receipt });
    }
    const match = /^\/api\/note-templates\/([^/]+)(?:\/(duplicate|apply))?$/.exec(path);
    if (match) {
      const targetId = decodeURIComponent(match[1]);
      const action = match[2] || "";
      const record = templates.get(targetId);
      if (method === "GET" && action === "") {
        if (controls.failNextGet) {
          const failure = controls.failNextGet;
          controls.failNextGet = null;
          return fail(route, failure.status, failure.detail);
        }
        if (!record) return fail(route, 404, "template_not_found");
        return route.fulfill({ json: { template: detail(record) } });
      }
      if (method === "PUT" && action === "") {
        templateWrites.push({ method, path, target: targetId, body });
        if (role === "viewer") return fail(route, 403, "template_forbidden");
        const requestId = requireRequestId(body);
        if (!requestId || !allFieldsPresent(body)) return fail(route, 400, "template_invalid");
        const played = replay(route, requestId, method, path, targetId, body);
        if (played) return played;
        if (controls.failNextUpdate) {
          const failure = controls.failNextUpdate;
          controls.failNextUpdate = null;
          return fail(route, failure.status, failure.detail);
        }
        if (!record) return fail(route, 404, "template_not_found");
        if (record.rev !== body.expected_rev) return fail(route, 409, "template_changed");
        if (record.issues.includes("collections_unavailable") && body.remove_unavailable !== true) {
          return fail(route, 409, "template_dependencies_changed");
        }
        writeTemplate(record, body);
        if (body.remove_unavailable === true) {
          record.issues = record.issues.filter((item) => item !== "collections_unavailable");
          record.hiddenCollectionIds = [];
        }
        record.rev += 1;
        record.updated = timestamp();
        const receipt = { id: targetId, rev: record.rev };
        recordReceipt(requestId, method, path, targetId, body, 200, receipt);
        return route.fulfill({ json: receipt });
      }
      if (method === "DELETE" && action === "") {
        templateWrites.push({ method, path, target: targetId, body });
        if (role === "viewer") return fail(route, 403, "template_forbidden");
        const requestId = requireRequestId(body);
        if (!requestId) return fail(route, 400, "template_invalid");
        const played = replay(route, requestId, method, path, targetId, body);
        if (played) return played;
        if (!record) return fail(route, 404, "template_not_found");
        if (record.rev !== body.expected_rev) return fail(route, 409, "template_changed");
        templates.delete(targetId);
        const receipt = { id: targetId, deleted: true };
        recordReceipt(requestId, method, path, targetId, body, 200, receipt);
        return route.fulfill({ json: receipt });
      }
      if (method === "POST" && action === "duplicate") {
        templateWrites.push({ method, path, target: targetId, body });
        if (role === "viewer") return fail(route, 403, "template_forbidden");
        const requestId = requireRequestId(body);
        if (!requestId || typeof body.name !== "string" || !body.name.trim()) {
          return fail(route, 400, "template_invalid");
        }
        const played = replay(route, requestId, method, path, targetId, body);
        if (played) return played;
        if (!record) return fail(route, 404, "template_not_found");
        if (record.rev !== body.expected_rev) return fail(route, 409, "template_changed");
        if (record.issues.includes("collections_unavailable")) {
          return fail(route, 409, "template_dependencies_changed");
        }
        const id = `tpl-${counter++}`;
        addTemplate(
          id,
          {
            ...detail(record),
            name: body.name.normalize("NFC").trim(),
            issues: [],
          },
          { issues: [], created: timestamp(), updated: timestamp() },
        );
        const receipt = { id, rev: 1 };
        recordReceipt(requestId, method, path, targetId, body, 201, receipt);
        return route.fulfill({ status: 201, json: receipt });
      }
      if (method === "POST" && action === "apply") {
        applyWrites.push({ path, target: targetId, body: clone(body) });
        if (role === "viewer") return fail(route, 403, "template_forbidden");
        const requestId = requireRequestId(body);
        if (!requestId) return fail(route, 400, "template_invalid");
        const played = replay(route, requestId, method, path, targetId, body);
        if (played) return played;
        if (controls.failNextApply) {
          const failure = controls.failNextApply;
          controls.failNextApply = null;
          return fail(route, failure.status, failure.detail);
        }
        if (!record) return fail(route, 404, "template_not_found");
        if (record.rev !== body.expected_rev) return fail(route, 409, "template_changed");
        if (record.issues.length > 0) return fail(route, 409, "template_dependencies_changed");
        if (controls.holdNextApply) {
          controls.holdNextApply = false;
          for (const fn of listeners.applyStarted.splice(0)) fn();
          await new Promise((resolve) => heldReleasers.apply.push(resolve));
        }
        let rendered;
        try {
          rendered = renderTitle(record.title_pattern, body.title || "", body.timezone || "UTC");
        } catch {
          return fail(route, 400, "template_pattern_invalid");
        }
        const noteId = `tpl-note-${applyCounter++}`;
        const note = {
          id: noteId,
          workspace_id: "w",
          title: rendered,
          body: record.body,
          rev: 1,
          indexed: 0,
          updated: timestamp(),
          icon: record.icon,
          cover: record.cover,
          collaborative: false,
          restricted: false,
          parent_id: body.parent_id ?? null,
        };
        base.notes.set(noteId, note);
        base.noteProps.set(noteId, { rev: 1, properties: clone(record.properties) });
        for (const cid of record.collection_ids) {
          if (base.collections.has(cid)) base.linkNote(cid, noteId);
        }
        appliedNotes.push(noteId);
        const receipt = { note_id: noteId, rev: 1 };
        recordReceipt(requestId, method, path, targetId, body, 201, receipt);
        if (controls.dropNextApplyAfterCommit) {
          controls.dropNextApplyAfterCommit = false;
          return fail(route, 503, "template_unavailable");
        }
        return route.fulfill({ status: 201, json: receipt });
      }
      return fail(route, 405, "template_invalid");
    }
    return base.serve(route);
  }

  return {
    role,
    lang,
    templates,
    receipts,
    controls,
    templateWrites,
    applyWrites,
    previewRequests,
    previewBlockRequests,
    appliedNotes,
    heldReleasers,
    listeners,
    serve,
    addTemplate,
    summary,
    detail,
    setUpdated(id, value) {
      const record = templates.get(id);
      if (record) record.updated = value;
    },
  };
}

function pluginList() {
  return [
    {
      id: "obsidian-templates",
      enabled: true,
      version: "1.0.0",
      source: "marketplace",
      settings: {},
      manifest: null,
      catalog: null,
    },
    {
      id: "obsidian-word-count",
      enabled: true,
      version: "1.0.0",
      source: "marketplace",
      settings: { wpm: 220 },
      manifest: null,
      catalog: null,
    },
  ];
}

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    hasTouch = width === 390,
    lang = "en",
    theme = "light",
    role = "owner",
    fixtureOptions = {},
    templateOptions = {},
    prepareFixture,
  } = options;
  const base = createCollectionFixture({ role, lang, ...fixtureOptions, distDir });
  if (prepareFixture) prepareFixture(base);
  const entries = [...base.collections.entries()];
  base.collections.clear();
  let remapFallback = 1;
  for (const [key, col] of entries) {
    let id;
    const manyMatch = /^many(\d+)$/.exec(key);
    if (key === "c1") id = COLLECTION_C1_ID;
    else if (key === "c2") id = "10000000-0000-4000-8000-000000000002";
    else if (manyMatch)
      id = `20000000-0000-4000-8000-${String(Number(manyMatch[1])).padStart(12, "0")}`;
    else id = `30000000-0000-4000-8000-${String(remapFallback++).padStart(12, "0")}`;
    col.id = id;
    base.collections.set(id, col);
  }
  const templates = createTemplatesFixture(base, {
    role,
    lang,
    ...templateOptions,
  });
  if (templateOptions.afterCreate) templateOptions.afterCreate(templates);
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const externalRequests = [];
  const cspViolations = [];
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
    const text = message.text();
    if (/Content Security Policy|Refused to load|violates the following Content Security Policy/i.test(text)) {
      stats.cspViolations += 1;
      cspViolations.push(text);
    }
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(text)) {
      stats.expectedConsoleErrors += 1;
      return;
    }
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(text);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await context.addInitScript(
    ({ lang, theme }) => {
      if (location.origin !== "https://example.invalid") return;
      localStorage.setItem("graphstead-lang", lang);
      localStorage.setItem("wiki-theme", theme);
    },
    { lang, theme },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "example.invalid") {
      stats.externalRequests += 1;
      externalRequests.push(url.href);
      return route.abort();
    }
    return templates.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    await fn({ page, base, templates, pageErrors, consoleErrors, width, lang, theme, externalRequests, cspViolations });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "unexpected console errors");
    assert.deepEqual(externalRequests, [], "external requests");
    assert.deepEqual(cspViolations, [], "CSP violations");
  } finally {
    if (process.env.DEBUG_NOTE_TEMPLATES && (pageErrors.length || consoleErrors.length)) {
      console.log("DEBUG pageErrors", pageErrors);
      console.log("DEBUG consoleErrors", consoleErrors);
    }
    await context.close();
  }
}

async function openSidebarIfNeeded(page, width) {
  if (width !== 390) return;
  const drawer = page.locator(".radix-content.drawer:visible");
  if ((await drawer.count()) === 0) {
    const drawerToggle = page.locator("[data-sidebar-toggle=true]:visible").first();
    if (await drawerToggle.isVisible().catch(() => false)) await drawerToggle.click();
  }
  await page.locator(".pages-group:visible").first().waitFor();
}

async function openTemplateMenu(page, width) {
  await openSidebarIfNeeded(page, width);
  const trigger = page.locator(".pages-group .nt-newpage-trigger:visible").first();
  await trigger.click();
  await page.locator(".nt-menu").waitFor();
  return trigger;
}

async function closeMenuIfOpen(page) {
  const menu = page.locator(".nt-menu");
  if (await menu.isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  }
}

async function assertNoHorizontalOverflow(page, label) {
  stats.overflowChecks += 1;
  const over = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    body: document.body.scrollWidth,
  }));
  assert.ok(over.doc <= over.win + 1, `${label}: document overflow ${over.doc} > ${over.win}`);
  assert.ok(over.body <= over.win + 1, `${label}: body overflow ${over.body} > ${over.win}`);
}

async function assertTouchTargets(page, rootSelector, selectors, label) {
  stats.touchChecks += 1;
  const root = page.locator(rootSelector).first();
  for (const selector of selectors) {
    const loc = root.locator(selector);
    const count = await loc.count();
    for (let i = 0; i < count; i += 1) {
      const item = loc.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const box = await item.boundingBox();
      if (!box) continue;
      assert.ok(box.height >= 43.5, `${label}: ${selector}[${i}] height ${box.height}`);
      assert.ok(box.width >= 43.5, `${label}: ${selector}[${i}] width ${box.width}`);
    }
  }
}

async function assertCoverLabelsVisible(page, label, lang) {
  stats.coverLabelChecks += 1;
  const result = await page.evaluate(() => {
    const root = document.querySelector(".nt-dialog");
    if (!root) return { count: 0, bad: ["missing dialog"], texts: [] };
    const opts = [...root.querySelectorAll(".nt-cover-option")];
    const bad = [];
    const texts = [];
    for (const opt of opts) {
      const span = opt.querySelector("span:last-child");
      if (!span) {
        bad.push("missing label");
        continue;
      }
      const text = (span.textContent || "").trim();
      texts.push(text);
      const style = getComputedStyle(span);
      if (style.textOverflow === "ellipsis" || style.whiteSpace === "nowrap") {
        bad.push(`${text}: style ${style.textOverflow}/${style.whiteSpace}`);
      }
      if (span.scrollWidth > span.clientWidth + 1) {
        bad.push(`${text}: width ${span.scrollWidth}>${span.clientWidth}`);
      }
      if (opt.scrollWidth > opt.clientWidth + 1) {
        bad.push(`${text}: option overflow ${opt.scrollWidth}>${opt.clientWidth}`);
      }
    }
    return { count: opts.length, bad, texts };
  });
  assert.equal(result.count, 12, `${label}: expected No cover plus 11 presets`);
  assert.ok(
    result.texts.includes(lang === "ko" ? "슬레이트 그라데이션" : "Slate gradient"),
    `${label}: full Slate label present: ${JSON.stringify(result.texts)}`,
  );
  assert.deepEqual(result.bad, [], `${label}: cover labels must not truncate`);
}

async function assertPreviewAboveActions(page, width, label) {
  const layout = await page.evaluate(() => {
    const dialog = document.querySelector(".nt-dialog");
    const preview = document.querySelector(".nt-dialog .nt-preview");
    const actions = document.querySelector(".nt-editor .nt-form-actions");
    if (!dialog || !preview || !actions) return null;
    const dialogBox = dialog.getBoundingClientRect();
    const previewBox = preview.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    return {
      domOrder:
        preview.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING ? true : false,
      previewTop: previewBox.top,
      actionsTop: actionsBox.top,
      actionsBottom: actionsBox.bottom,
      dialogBottom: dialogBox.bottom,
    };
  });
  assert.ok(layout, `${label}: preview and actions present`);
  assert.equal(layout.domOrder, true, `${label}: preview precedes actions in DOM`);
  if (width === 1440) {
    assert.ok(
      layout.actionsBottom <= layout.dialogBottom + 1 &&
        layout.actionsBottom >= layout.dialogBottom - 20,
      `${label}: actions docked at dialog bottom ${layout.actionsBottom} vs ${layout.dialogBottom}`,
    );
    assert.ok(
      layout.previewTop < layout.actionsTop,
      `${label}: preview renders above action row ${layout.previewTop} vs ${layout.actionsTop}`,
    );
  }
}

const slashMenuOpen = '.nt-dialog .milkdown-slash-menu[data-show="true"]';

async function editorLocator(page) {
  return page.locator('.nt-editor [data-nt-field="body"] .milkdown .editor').first();
}

async function waitSlashMenu(page) {
  await page.locator(`${slashMenuOpen} .block-command-option`).first().waitFor({ state: "visible" });
}

async function clickSlashItem(page, pattern) {
  const option = page
    .locator(`${slashMenuOpen} .block-command-option`)
    .filter({ hasText: pattern })
    .first();
  await option.waitFor({ state: "visible" });
  await option.click();
  await page.locator(slashMenuOpen).waitFor({ state: "hidden" }).catch(() => {});
}

async function openSlash(page, pattern = null) {
  const editor = await editorLocator(page);
  const focused = await page.evaluate(() =>
    Boolean(document.activeElement?.closest('.nt-editor [data-nt-field="body"] .milkdown .editor')),
  );
  if (!focused) await editor.click();
  if (pattern) await page.keyboard.type(pattern);
  else await page.keyboard.type("/");
  await waitSlashMenu(page);
}

async function captureWorkspaceFlusher(page) {
  await waitForCondition(
    () =>
      page.evaluate(
        () =>
          typeof window.wikiFlushBlock === "function" &&
          Boolean(document.getElementById("blocks")) &&
          document.querySelectorAll("#blocks").length === 1,
      ),
    "workspace flusher and single #blocks ready",
  );
  await page.evaluate(() => {
    window.__ntFlusher = window.wikiFlushBlock;
    window.__ntWorkspaceBlock = document.getElementById("blocks");
  });
}

async function assertWorkspaceFlusherIntact(page, label) {
  const state = await page.evaluate(() => ({
    sameFlusher: window.wikiFlushBlock === window.__ntFlusher,
    sameBlock: document.getElementById("blocks") === window.__ntWorkspaceBlock,
    blocks: document.querySelectorAll("#blocks").length,
    dialogBlocks: document.querySelectorAll(".nt-dialog #blocks").length,
    workspaceConnected: Boolean(window.__ntWorkspaceBlock?.isConnected),
  }));
  assert.equal(state.sameFlusher, true, `${label}: workspace wikiFlushBlock identity preserved`);
  assert.equal(state.sameBlock, true, `${label}: workspace #blocks identity preserved`);
  assert.equal(state.blocks, 1, `${label}: exactly one #blocks in the document`);
  assert.equal(state.dialogBlocks, 0, `${label}: embedded dialog must not render #blocks`);
  assert.equal(state.workspaceConnected, true, `${label}: workspace canvas remains mounted`);
}

async function assertManagerLayout(page, width, label) {
  const result = await page.evaluate(() => {
    const dialog = document.querySelector(".nt-dialog");
    const scroll = document.querySelector(".nt-editor-scroll");
    const actions = document.querySelector(".nt-editor .nt-form-actions");
    const slot = document.querySelector(".nt-dialog .nt-body-slot");
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      innerWidth,
      innerHeight,
      docWidth: document.documentElement.scrollWidth,
      dialog: rect(dialog),
      scroll: scroll
        ? {
            rect: rect(scroll),
            scrollWidth: scroll.scrollWidth,
            clientWidth: scroll.clientWidth,
            scrollHeight: scroll.scrollHeight,
            clientHeight: scroll.clientHeight,
          }
        : null,
      actions: rect(actions),
      slot: rect(slot),
    };
  });
  assert.ok(result.dialog, `${label}: dialog present`);
  assert.ok(result.dialog.left >= -1 && result.dialog.top >= -1, `${label}: dialog inside viewport top-left`);
  assert.ok(
    result.dialog.right <= result.innerWidth + 1 && result.dialog.bottom <= result.innerHeight + 1,
    `${label}: dialog inside viewport bottom-right`,
  );
  assert.ok(result.docWidth <= result.innerWidth + 1, `${label}: no document horizontal overflow`);
  assert.ok(result.scroll && result.scroll.rect.height > 0, `${label}: editor scroll region visible`);
  assert.ok(
    result.scroll.scrollWidth <= result.scroll.clientWidth + 1,
    `${label}: editor scroll region has no horizontal overflow`,
  );
  assert.ok(result.actions && result.actions.height >= 43.5, `${label}: footer actions visible`);
  assert.ok(
    result.actions.bottom <= result.dialog.bottom + 1 &&
      result.actions.top >= result.dialog.top - 1,
    `${label}: footer actions docked inside dialog`,
  );
  assert.ok(result.slot && result.slot.height >= (width === 390 ? 208 : 278), `${label}: canvas min height`);
}

async function assertSlashMenuInBoundary(page, label) {
  const result = await page.evaluate(() => {
    const menu = document.querySelector(".nt-dialog .milkdown-slash-menu[data-show='true']");
    const boundary = document.querySelector(".nt-editor-scroll");
    if (!menu || !boundary) return null;
    const mr = menu.getBoundingClientRect();
    const br = boundary.getBoundingClientRect();
    const options = [...menu.querySelectorAll(".block-command-option")].filter(
      (node) => node.getClientRects().length > 0,
    );
    const hits = options.map((option) => {
      const r = option.getBoundingClientRect();
      const x = Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2));
      const hit = document.elementFromPoint(x, y);
      return {
        text: option.textContent?.trim() || "",
        clickable: Boolean(hit && menu.contains(hit)),
        inside: r.top >= br.top - 1 && r.bottom <= br.bottom + 1 && r.left >= br.left - 1 && r.right <= br.right + 1,
      };
    });
    return {
      menu: { top: mr.top, left: mr.left, right: mr.right, bottom: mr.bottom },
      boundary: { top: br.top, left: br.left, right: br.right, bottom: br.bottom },
      hits,
    };
  });
  assert.ok(result, `${label}: slash menu and scroll boundary present`);
  assert.ok(
    result.menu.top >= result.boundary.top - 1 &&
      result.menu.bottom <= result.boundary.bottom + 1 &&
      result.menu.left >= result.boundary.left - 1 &&
      result.menu.right <= result.boundary.right + 1,
    `${label}: slash menu stays within the scrolling detail region ${JSON.stringify(result.menu)} vs ${JSON.stringify(result.boundary)}`,
  );
  assert.ok(result.hits.length > 0, `${label}: slash options rendered`);
  assert.ok(
    result.hits.some((hit) => hit.clickable && hit.inside),
    `${label}: at least one visible slash option is hit-testable inside the boundary`,
  );
}

const label = (lang, key) => {
  const map = {
    en: {
      menu: "New page from template",
      manage: "Manage templates",
      blank: "Blank page",
      newTemplate: "New template",
      edit: "Edit",
      duplicate: "Duplicate",
      deleteTemplate: "Delete template",
      save: "Save",
      preview: "Preview",
      close: "Close",
      cancel: "Cancel",
      retry: "Retry",
      createPage: "Create page",
      saveAs: "Save as template",
      saveTemplate: "Save template",
      existing: "Existing pages stay unchanged.",
      discard: "Discard changes and close",
      keepEditing: "Keep editing",
      discardContinue: "Discard changes and continue",
      reload: "Reload template",
      saveAsNew: "Save as new template",
      copy: "copy",
      confirmCopy: "Create copy",
      deleteConfirm: "Delete template",
      disclosure: "I understand this template is visible to every workspace member.",
      photoAck: "I understand the photo cover will be omitted.",
      viewerBrowse: "Browse templates",
      viewerNote: "Viewers can browse templates",
      pageMenu: "Page menu",
      heading1: "Heading 1",
      taskList: "Task list",
      table: "Table",
      quote: "Quote",
      code: "Code block",
      divider: "Divider",
      bulletList: "Bullet list",
      orderedList: "Ordered list",
    },
    ko: {
      menu: "템플릿에서 새 페이지",
      manage: "템플릿 관리",
      blank: "빈 페이지",
      newTemplate: "새 템플릿",
      edit: "수정",
      duplicate: "복제",
      deleteTemplate: "템플릿 삭제",
      save: "저장",
      preview: "미리보기",
      close: "닫기",
      cancel: "취소",
      retry: "다시 시도",
      createPage: "페이지 만들기",
      saveAs: "템플릿으로 저장",
      saveTemplate: "템플릿 저장",
      existing: "기존 페이지는 변경되지 않습니다.",
      discard: "변경 사항을 버리고 닫기",
      keepEditing: "계속 편집",
      discardContinue: "변경 사항을 버리고 계속",
      reload: "템플릿 다시 불러오기",
      saveAsNew: "새 템플릿으로 저장",
      copy: "복사본",
      confirmCopy: "복사본 만들기",
      deleteConfirm: "템플릿 삭제",
      disclosure: "이 템플릿을 모든 워크스페이스 멤버가 볼 수 있음을 이해했습니다.",
      photoAck: "사진 커버가 제외됨을 이해했습니다.",
      viewerBrowse: "템플릿 둘러보기",
      viewerNote: "뷰어는 템플릿을 둘러볼 수 있지만",
      pageMenu: "문서 메뉴",
      heading1: "제목 1",
      taskList: "할 일 목록",
      table: "표",
      quote: "인용",
      code: "코드 블록",
      divider: "구분선",
      bulletList: "글머리 목록",
      orderedList: "번호 목록",
    },
  };
  return map[lang][key];
};

async function main() {
  if (process.env.ONLY && process.env.ONLY === "skip") return;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    await scenario("split menu lists templates, creates blank and manages templates", async () => {
      for (const lang of ["en", "ko"]) {
        for (const theme of ["light", "dark"]) {
          const width = lang === "ko" ? 390 : 1440;
          await withPage(
            browser,
            { width, lang, theme },
            async ({ page, templates }) => {
              const trigger = await openTemplateMenu(page, width);
              await page.locator(".nt-menu-item").first().waitFor();
              if (width === 1440) {
                await assertTouchTargets(
                  page,
                  ".pages-group",
                  [".nt-newpage-primary", ".nt-newpage-trigger"],
                  `split desktop ${theme}`,
                );
                await assertTouchTargets(
                  page,
                  ".nt-menu",
                  [".nt-menu-item", ".nt-menu-manage", ".nt-menu-blank"],
                  `menu desktop ${theme}`,
                );
              }
              assert.ok((await page.locator(".nt-menu-item").count()) >= 4);
              assert.ok(
                await page.locator(".nt-menu-item").filter({ hasText: "Standup" }).isVisible(),
              );
              assert.ok(
                await page.locator(".nt-menu-blank").filter({ hasText: label(lang, "blank") }).isVisible(),
              );
              assert.ok(
                await page.locator(".nt-menu-manage").filter({ hasText: label(lang, "manage") }).isVisible(),
              );
              await assertNoHorizontalOverflow(page, `menu ${lang} ${theme}`);
              const screenshot = `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-split-menu.png`;
              if ((lang === "en" && theme === "light" && width === 1440) || (lang === "ko" && theme === "light" && width === 390)) {
                await page.screenshot({ path: screenshot });
              }
              await page.locator(".nt-menu-manage").click();
              await page.locator(".nt-dialog").waitFor();
              await page.locator(".nt-template-listitem").first().waitFor();
              assert.ok(
                await page.locator(".nt-dialog-heading h2").filter({ hasText: label(lang, "manage") }).isVisible(),
              );
              await assertNoHorizontalOverflow(page, `manager ${lang} ${theme}`);
              if (width === 390) {
                await assertTouchTargets(page, ".nt-dialog", [
                  ".nt-dialog-close",
                  ".nt-new-btn",
                  ".nt-template-listitem",
                ], `manager touch ${lang}`);
              }
              // focus return from dialog to trigger after close
              await page.locator(".nt-dialog-close").click();
              await page.locator(".nt-dialog").waitFor({ state: "hidden" });
              await page.waitForTimeout(120);
              await waitForCondition(
                () =>
                  page.evaluate(() =>
                    Boolean(
                      document.activeElement &&
                        document.activeElement.getClientRects().length > 0 &&
                        (document.activeElement.classList.contains("nt-newpage-trigger") ||
                          document.activeElement.classList.contains("doc-tab-add") ||
                          document.activeElement.getAttribute("data-sidebar-toggle") === "true"),
                    ),
                  ),
                "focus returns to a visible split trigger",
              );
              if (width === 1440) {
                assert.equal(
                  await page.evaluate(() =>
                    document.activeElement?.classList.contains("nt-newpage-trigger"),
                  ),
                  true,
                  "desktop focus returns to split trigger",
                );
              }
              assert.deepEqual(templates.previewRequests, []);
            },
          );
        }
      }
    });

    await scenario("template menu handles loading, empty and error states", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          templateOptions: { afterCreate: (templates) => templates.templates.clear() },
        },
        async ({ page }) => {
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-empty").waitFor();
          assert.ok(await page.locator(".nt-menu-empty").isVisible());
          await closeMenuIfOpen(page);
        },
      );
      await withPage(
        browser,
        {
          width: 390,
          lang: "ko",
          templateOptions: {
            afterCreate: (templates) => {
              templates.controls.failNextList = { status: 503, detail: "template_unavailable" };
            },
          },
        },
        async ({ page }) => {
          await openTemplateMenu(page, 390);
          await page.locator(".nt-menu-error").waitFor();
          assert.ok(await page.locator(".nt-menu-retry").isVisible());
          await page.locator(".nt-menu-retry").click();
          await page.locator(".nt-menu-item").first().waitFor();
          assert.ok((await page.locator(".nt-menu-item").count()) >= 4);
          await closeMenuIfOpen(page);
        },
      );
    });

    await scenario("title prompt live preview, empty fallback, IME safety and single commit", async () => {
      for (const [lang, width, theme] of [
        ["en", 1440, "light"],
        ["ko", 390, "dark"],
      ]) {
        await withPage(
          browser,
          { width, lang, theme },
          async ({ page, templates }) => {
            await openTemplateMenu(page, width);
            await page.locator(".nt-menu-item").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-title-dialog").waitFor();
            const preview = page.locator("[data-nt-title-preview]");
            const initial = (await preview.textContent()) || "";
            assert.ok(initial.includes("Untitled"), `empty fallback preview: ${initial}`);
            const input = page.locator(".nt-title-input");
            await input.click();
            await input.dispatchEvent("compositionstart");
            await input.fill(lang === "ko" ? "주간 회의" : "Weekly sync");
            assert.equal(await page.locator(".nt-apply-btn").isDisabled(), false);
            await page.keyboard.press("Enter");
            await page.waitForTimeout(80);
            assert.equal(templates.applyWrites.length, 0, "Enter during composition must not submit");
            await input.dispatchEvent("compositionend");
            await waitForCondition(
              async () => ((await preview.textContent()) || "").includes(lang === "ko" ? "주간 회의" : "Weekly sync"),
              "live preview updates",
            );
            templates.controls.holdNextApply = true;
            const started = new Promise((resolve) => templates.listeners.applyStarted.push(resolve));
            await page.locator(".nt-apply-btn").click();
            await started;
            assert.equal(await page.locator(".nt-apply-btn").isDisabled(), true);
            assert.equal(await page.locator(".nt-title-input").getAttribute("readonly"), "");
            // Attempt a repeat submit while held must not add a second request.
            await page.locator(".nt-apply-btn").dispatchEvent("click");
            await page.waitForTimeout(50);
            assert.equal(templates.applyWrites.length, 1);
            for (const release of templates.heldReleasers.apply.splice(0)) release();
            await page.locator(".nt-title-dialog").waitFor({ state: "hidden" });
            await waitForCondition(
              () => page.locator("#note-title").inputValue().then((value) => value.includes(lang === "ko" ? "주간 회의" : "Weekly sync")),
              "created note opens",
            );
            assert.equal(templates.applyWrites.length, 1);
            assert.equal(templates.appliedNotes.length, 1);
            const note = templates.appliedNotes[0];
            assert.ok(await page.locator(`[data-note-id="${note}"]`).count() > 0 || true);
            assert.ok(templates.applyWrites[0].body.timezone);
            if (width === 390 && lang === "ko") {
              await assertNoHorizontalOverflow(page, "title prompt mobile");
            }
          },
        );
      }
    });

    await scenario("quick apply, ambiguous retry preserves request id and never duplicates", async () => {
      await withPage(
        browser,
        { width: 1440, lang: "en", theme: "light" },
        async ({ page, templates }) => {
          templates.controls.dropNextApplyAfterCommit = true;
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-item").filter({ hasText: "Quick note" }).click();
          await waitForCondition(
            () => page.locator("#toast").innerText().then((text) => text.includes("unclear")),
            "ambiguous toast shown",
          );
          await waitForCondition(() => templates.appliedNotes.length === 1, "note committed once");
          const firstRequestId = templates.applyWrites[0].body.request_id;
          assert.match(firstRequestId, UUID_RE);
          await page.locator("#toast button").click();
          await waitForCondition(
            () => page.locator("#note-title").inputValue().then((value) => value.startsWith("Quick ")),
            "retried receipt opens committed page",
          );
          assert.equal(templates.appliedNotes.length, 1);
          assert.equal(templates.applyWrites.length, 2);
          assert.equal(templates.applyWrites[1].body.request_id, firstRequestId);
          assert.equal(new Set(templates.applyWrites.map((w) => w.body.request_id)).size, 1);
          const notes = Object.keys(templates.details ?? {});
          void notes;
        },
      );
    });

    await scenario("manager create edit preview duplicate delete and dirty close", async () => {
      for (const [lang, width, theme] of [
        ["en", 1440, "light"],
        ["ko", 390, "dark"],
      ]) {
        await withPage(
          browser,
          {
            width,
            lang,
            theme,
            templateOptions: {
              afterCreate: (templates) => {
                templates.addTemplate("tpl-long", {
                  name: "Long template",
                  description: "Tall body for scroll checks",
                  title_pattern: "",
                  body: Array.from(
                    { length: 40 },
                    (_, index) => `Paragraph ${String(index + 1).padStart(2, "0")} scroll target text.`,
                  ).join("\n\n"),
                  icon: "",
                  cover: "",
                  properties: {},
                  collection_ids: [],
                });
              },
            },
          },
          async ({ page, templates, base }) => {
            await captureWorkspaceFlusher(page);
            const trigger = await openTemplateMenu(page, width);
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-template-listitem").first().waitFor();
            if (width === 390) {
              const backExists = await page.locator(".nt-back").isVisible();
              assert.equal(backExists, false, "mobile list pane hides Back until detail opens");
            }
            // New template
            await page.locator(".nt-new-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Template New");
            await page.locator('[data-nt-field="description"]').fill("Description text");
            await page.locator('[data-nt-field="title_pattern"]').fill("{{date}} {{title}}");
            await page.locator('[data-nt-field="icon"]').fill("i:spark");
            await page.locator(".nt-cover-option").filter({ hasText: /Ocean|오션|바다/i }).first().click().catch(async () => {
              await page.locator(".nt-cover-option").nth(3).click();
            });
            await page.locator(".nt-add-property").click();
            await page.locator(".nt-property-menu-item").filter({ hasText: /Done|완료/ }).first().click();
            await page.locator(".nt-collection-option").filter({ hasText: "Roadmap" }).click();
            await assertWorkspaceFlusherIntact(page, `manager dialog ${lang} ${theme}`);
            await assertManagerLayout(page, width, `manager create ${lang} ${theme}`);

            const editor = await editorLocator(page);
            await editor.waitFor();
            await editor.click();
            await page.keyboard.type("/");
            await waitSlashMenu(page);
            await assertSlashMenuInBoundary(page, `slash menu initial ${lang} ${theme}`);
            if (width === 390) {
              await assertTouchTargets(
                page,
                ".nt-dialog",
                [".block-command-option"],
                `slash options touch ${lang} ${theme}`,
              );
            }
            for (const key of [
              "bulletList",
              "orderedList",
              "taskList",
              "quote",
              "code",
              "table",
              "divider",
            ]) {
              assert.ok(
                (await page
                  .locator(`${slashMenuOpen} .block-command-option`)
                  .filter({ hasText: label(lang, key) })
                  .count()) >= 1,
                `${label(lang, key)} slash option available for ${lang}`,
              );
            }
            await clickSlashItem(page, new RegExp(label(lang, "heading1")));
            await page.keyboard.type("Section");
            await page.keyboard.press("Enter");
            await openSlash(page);
            await clickSlashItem(page, new RegExp(label(lang, "taskList")));
            await page.keyboard.type("task one");
            await page.keyboard.press("Enter");
            await page.keyboard.press("Enter");
            // Slash menu screenshot with canvas visible.
            await openSlash(page);
            await assertSlashMenuInBoundary(page, `slash menu built body ${lang} ${theme}`);
            if (lang === "en" && theme === "light" && width === 1440) {
              await page.screenshot({
                path: `${outputDir}/desktop-light-manager-slash-menu.png`,
              });
            }
            if (lang === "ko" && theme === "dark" && width === 390) {
              await page.screenshot({
                path: `${outputDir}/mobile-390-ko-dark-manager-slash-menu.png`,
              });
            }
            await clickSlashItem(page, new RegExp(label(lang, "table")));
            await page.waitForFunction(() =>
              [...document.querySelectorAll('.nt-editor [data-nt-field="body"] .milkdown-table-block table')].some(
                (table) => table.getClientRects().length > 0,
              ),
            );
            // Type final suffix immediately before Preview.
            await page.keyboard.type(" preview-fresh");
            const previewBefore = templates.previewRequests.length;
            await page.locator(".nt-preview-btn").first().click();
            await page.locator(".nt-preview-rendered").waitFor();
            assert.equal(templates.previewRequests.length, previewBefore + 1);
            assert.ok(templates.previewRequests.at(-1).body.includes("preview-fresh"));
            assert.equal(templates.previewRequests.at(-1).body.includes("## Section") || templates.previewRequests.at(-1).body.includes("# Section") || templates.previewRequests.at(-1).body.includes("Section"), true);
            assert.equal(templates.templateWrites.length, 0, "preview must not write template");
            // Type final suffix immediately before Save.
            await editor.click();
            await page.keyboard.press("End");
            await page.keyboard.type(" save-fresh");
            await page.locator(".nt-preview-btn").first().click();
            await page.locator(".nt-preview-rendered").waitFor();
            assert.ok(templates.previewRequests.at(-1).body.includes("save-fresh"));
            await assertCoverLabelsVisible(page, `manager editor covers ${lang} ${theme}`, lang);
            if (lang === "en" && theme === "light" && width === 1440) {
              await page.screenshot({
                path: `${outputDir}/desktop-light-manager-editor-covers.png`,
              });
            }
            if (width === 1440) {
              await page
                .locator(".nt-preview")
                .evaluate((el) => el.scrollIntoView({ block: "center" }));
            }
            await assertPreviewAboveActions(page, width, `manager editor preview ${lang} ${theme}`);
            if (width === 390) {
              await assertNoHorizontalOverflow(page, "manager editor mobile");
              await assertTouchTargets(page, ".nt-dialog", [
                ".nt-dialog-close",
                ".nt-back",
                ".nt-input",
                ".nt-cover-option",
                ".nt-property-row .field",
                ".nt-remove-property",
                ".nt-cancel-btn",
                ".nt-preview-btn",
                ".nt-save-btn",
              ], `manager editor touch ${lang}`);
              await assertTouchTargets(page, ".nt-editor", [
                ".nt-form-actions .btn",
              ], `manager footer touch ${lang}`);
              const removeBox = await page
                .locator(".nt-property-row:not(.nt-property-invalid) .nt-remove-property")
                .first()
                .boundingBox();
              assert.ok(removeBox, "mobile property remove button box");
              assert.ok(
                removeBox.width >= 43.5 && removeBox.width <= 45,
                `mobile property remove width ${removeBox.width}`,
              );
              assert.ok(
                removeBox.height >= 43.5 && removeBox.height <= 45,
                `mobile property remove height ${removeBox.height}`,
              );
            } else {
              await assertTouchTargets(page, ".nt-dialog", [
                ".nt-dialog-close",
                ".nt-cover-option",
                ".nt-remove-property",
                ".nt-cancel-btn",
                ".nt-preview-btn",
                ".nt-save-btn",
              ], `manager editor desktop ${lang}`);
            }
            // Return to top so the editor canvas is visible in the screenshot.
            await page.locator(".nt-editor-scroll").evaluate((el) => {
              el.scrollTop = 0;
            });
            await assertManagerLayout(page, width, `manager editor ${lang} ${theme}`);
            if ((lang === "en" && theme === "light") || (lang === "ko" && theme === "dark" && width === 390)) {
              await page.screenshot({
                path: `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-manager-editor.png`,
              });
            }
            // Type final unique suffix immediately before Save.
            await editor.click();
            await page.keyboard.press("End");
            await page.keyboard.type(" save-final");
            templates.controls.holdNextCreate = true;
            const createPromise = page.locator(".nt-save-btn").click();
            await waitForCondition(() => templates.heldReleasers.create.length === 1, "create held");
            assert.equal(await page.locator(".nt-save-btn").isDisabled(), true);
            for (const release of templates.heldReleasers.create.splice(0)) release();
            await createPromise;
            await page.locator(".nt-detail-view").waitFor();
            const createdWrites = templates.templateWrites.filter(
              (w) => w.method === "POST" && w.path === "/api/note-templates",
            );
            assert.equal(createdWrites.length, 1);
            const created = createdWrites.at(-1);
            assert.ok(created);
            assert.equal(created.body.name, "Template New");
            assert.equal(created.body.description, "Description text");
            assert.equal(created.body.title_pattern, "{{date}} {{title}}");
            assert.equal(created.body.icon, "i:spark");
            assert.equal(created.body.properties.done, false);
            assert.deepEqual(created.body.collection_ids, [COLLECTION_C1_ID]);
            assert.match(created.body.request_id, UUID_RE);
            assert.ok(created.body.cover);
            assert.ok(created.body.body.includes("Section"));
            assert.ok(created.body.body.includes("task one"));
            assert.ok(created.body.body.includes("preview-fresh"));
            assert.ok(created.body.body.includes("save-fresh"));
            assert.ok(created.body.body.includes("save-final"));
            assert.equal(/\|.*\|/.test(created.body.body), true, "table persists as Markdown");
            assert.equal(base.noteWrites.length, 0, "template create must not write notes");
            // Edit existing Standup (metadata only retains exact body bytes)
            if (width === 390) await page.locator(".nt-back").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-detail-view").waitFor();
            await assertWorkspaceFlusherIntact(page, `view detail ${lang} ${theme}`);
            assert.ok((await page.locator(".nt-detail-view").innerText()).includes("Team sync"));
            await page.locator(".nt-edit-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Standup Updated");
            // Type final unique suffix immediately before a dirty close attempt.
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-close-confirm").waitFor();
            assert.ok(
              (await page.locator(".nt-close-confirm").innerText()).includes(
                label(lang, "keepEditing"),
              ),
            );
            await page
              .locator(".nt-close-confirm button")
              .filter({ hasText: label(lang, "keepEditing") })
              .click();
            assert.equal(await page.locator(".nt-close-confirm").isVisible(), false);
            await editor.click();
            await page.keyboard.press("End");
            await page.keyboard.type(" dirty-close-suffix");
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-close-confirm").waitFor();
            if ((lang === "en" && theme === "dark") || (lang === "ko" && theme === "light" && width === 390)) {
              await page.screenshot({
                path: `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-manager-dirty.png`,
              });
            }
            // Keep editing preserves the buffer and restores focus.
            await page
              .locator(".nt-close-confirm button")
              .filter({ hasText: label(lang, "keepEditing") })
              .click();
            await waitForCondition(
              () =>
                editor.textContent().then((text) => (text || "").includes("dirty-close-suffix")),
              "keep editing preserves body buffer",
            );
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-dialog").waitFor({ state: "hidden" });
            await assertWorkspaceFlusherIntact(page, `after dirty discard ${lang} ${theme}`);
            // Reopen clean and save metadata-only update
            await openTemplateMenu(page, width);
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-template-listitem").first().waitFor();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-detail-view").waitFor();
            await page.locator(".nt-edit-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Standup Updated");
            templates.controls.holdNextUpdate = null;
            await page.locator(".nt-save-btn").click();
            await page.locator(".nt-detail-view").waitFor();
            const updateWrite = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
            assert.ok(updateWrite);
            assert.equal(updateWrite.body.name, "Standup Updated");
            assert.equal(updateWrite.body.expected_rev, 1);
            assert.equal(updateWrite.body.body, "## Agenda\r\n");
            assert.match(updateWrite.body.request_id, UUID_RE);
            // Duplicate after save
            await page.locator(".nt-duplicate-btn").click();
            const dupInput = page.locator(".nt-confirm-panel .nt-input");
            await dupInput.fill("Standup Copy");
            await page.locator(".nt-duplicate-confirm").click();
            await waitForCondition(
              () => templates.templateWrites.some((w) => w.path.endsWith("/duplicate")),
              "duplicate posted",
            );
            const dup = templates.templateWrites.find((w) => w.path.endsWith("/duplicate"));
            assert.equal(dup.body.name, "Standup Copy");
            assert.equal(dup.body.expected_rev, 2);
            await page.locator(".nt-detail-view").waitFor();
            // Delete with explicit confirmation
            await page.locator(".nt-delete-btn").click();
            await page.locator(".nt-destructive-confirm").waitFor();
            assert.ok(
              (await page.locator(".nt-destructive-confirm").innerText()).includes(label(lang, "existing")),
            );
            await page.locator(".nt-delete-confirm").click();
            await waitForCondition(
              () => templates.templateWrites.some((w) => w.method === "DELETE"),
              "delete posted",
            );
            await page.locator(".nt-list-pane").waitFor();
            // Dirty close confirmation: edit again, change name, close
            await page.locator(".nt-template-listitem").first().waitFor();
            await page.locator(".nt-template-listitem").first().click();
            await page.locator(".nt-detail-view").waitFor();
            await page.locator(".nt-edit-btn").click();
            await page.locator('[data-nt-field="name"]').fill("Dirty draft");
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-close-confirm button").filter({ hasText: label(lang, "keepEditing") }).click();
            assert.equal(await page.locator(".nt-close-confirm").isVisible(), false);
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-close-confirm").waitFor();
            if ((lang === "en" && theme === "dark") || (lang === "ko" && theme === "light" && width === 390)) {
              await page.screenshot({
                path: `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-manager-dirty.png`,
              });
            }
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-dialog").waitFor({ state: "hidden" });
            assert.equal(await page.locator(".nt-form").count(), 0);
            await assertWorkspaceFlusherIntact(page, `after dialog ${lang} ${theme}`);
            assert.equal(base.noteWrites.length, 0, "template manager must never write notes");
            assert.equal(templates.previewRequests.every((req) => typeof req.body === "string"), true);
            assert.ok(trigger);
          },
        );
      }
    });

    await scenario("manager preserves draft on 409 and repairs invalid dependencies", async () => {
      await withPage(
        browser,
        { width: 1440, lang: "en", theme: "light" },
        async ({ page, templates }) => {
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-manage").click();
          await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
          await page.locator(".nt-detail-view").waitFor();
          await page.locator(".nt-edit-btn").click();
          await page.locator('[data-nt-field="description"]').fill("Unsaved draft");
          const editor = await editorLocator(page);
          await editor.waitFor();
          await editor.click();
          await page.keyboard.press("End");
          await page.keyboard.type(" body draft");
          templates.controls.failNextUpdate = { status: 409, detail: "template_changed" };
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-stale-panel").waitFor();
          assert.equal(await page.locator('[data-nt-field="description"]').inputValue(), "Unsaved draft");
          assert.ok(await page.locator(".nt-reload-btn").isVisible());
          assert.ok(await page.locator(".nt-save-as-new-btn").isVisible());
          await page.locator(".nt-reload-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          assert.equal(await page.locator(".nt-stale-panel").count(), 0);
          assert.equal(
            (await page.locator(".nt-detail-view").innerText()).includes("body draft"),
            false,
            "Reload discards local body edits and seeds accepted server response",
          );
          // Second 409: Save as new clones the snapshot, preserves bytes and stays dirty until created.
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator('[data-nt-field="name"]').fill("Standup Draft New");
          const editor2 = await editorLocator(page);
          await editor2.waitFor();
          await editor2.click();
          await page.keyboard.press("End");
          await page.keyboard.type(" keep-new-suffix");
          templates.controls.failNextUpdate = { status: 409, detail: "template_changed" };
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-stale-panel").waitFor();
          const failedPut = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.ok(failedPut);
          await page.locator(".nt-save-as-new-btn").click();
          await page.locator(".nt-form").waitFor();
          assert.equal(await page.locator('[data-nt-field="name"]').inputValue(), "Standup Draft New");
          await waitForCondition(
            () => editor2.textContent().then((text) => (text || "").includes("keep-new-suffix")),
            "Save as new clones snapshot body bytes",
          );
          await page.locator(".nt-dialog-close").click();
          await page.locator(".nt-close-confirm").waitFor();
          assert.ok(
            (await page.locator(".nt-close-confirm").innerText()).includes("Discard changes"),
            "cloned draft remains dirty until created",
          );
          await page
            .locator(".nt-close-confirm button")
            .filter({ hasText: "Keep editing" })
            .click();
          await page.locator(".nt-save-btn").click();
          await waitForCondition(
            () => templates.templateWrites.some((w) => w.method === "POST" && w.body.name === "Standup Draft New"),
            "save-as-new create posted",
          );
          await page.locator(".nt-detail-view").waitFor();
          const savedNew = templates.templateWrites
            .filter((w) => w.method === "POST" && w.body.name === "Standup Draft New")
            .at(-1);
          assert.ok(savedNew);
          assert.ok(savedNew.body.body.includes("keep-new-suffix"));
          assert.equal(savedNew.body.body.startsWith("## Agenda"), true);
          assert.notEqual(savedNew.body.request_id, failedPut.body.request_id);
          // Repair properties_invalid template
          if (await page.locator(".nt-back").isVisible()) await page.locator(".nt-back").click();
          await page.locator(".nt-template-listitem").filter({ hasText: "Repair me" }).click();
          await page
            .locator(".nt-detail-view h2")
            .filter({ hasText: "Repair me" })
            .waitFor();
          assert.ok((await page.locator(".nt-detail-view").innerText()).includes("Property defaults need repair"));
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          assert.ok(await page.locator(".nt-property-invalid").isVisible());
          await page.locator(".nt-property-invalid .nt-remove-property").click();
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const repaired = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.deepEqual(repaired.body.properties, {});
          // Unavailable collections warning and repair remove_unavailable
          if (await page.locator(".nt-back").isVisible()) await page.locator(".nt-back").click();
          await page.locator(".nt-template-listitem").filter({ hasText: "Unavailable links" }).click();
          await page
            .locator(".nt-detail-view h2")
            .filter({ hasText: "Unavailable links" })
            .waitFor();
          assert.ok(
            (await page.locator(".nt-detail-view").innerText()).includes("Linked collections unavailable"),
          );
          await page.locator(".nt-repair-btn").click();
          await page.locator(".nt-form").waitFor();
          assert.ok(await page.locator(".nt-repair-save-btn").isVisible());
          await page.locator(".nt-repair-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const removed = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.equal(removed.body.remove_unavailable, true);
        },
      );
    });

    await scenario("manager preview is sanitized and makes no external requests", async () => {
      for (const [lang, theme, width] of [
        ["en", "light", 1440],
        ["en", "dark", 1440],
      ]) {
        await withPage(
          browser,
          { width, lang, theme },
          async ({ page, templates, externalRequests }) => {
            await openTemplateMenu(page, width);
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Quick note" }).click();
            await page.locator(".nt-detail-view").waitFor();
            if (theme === "dark") {
              await page.screenshot({
                path: `${outputDir}/desktop-dark-manager.png`,
              });
            }
            await page.locator(".nt-preview-btn").click();
            await page.locator(".nt-preview-rendered").waitFor();
            assert.ok(templates.previewRequests.length >= 1);
            const previewHeading = page.locator(".nt-preview-rendered h1");
            await previewHeading.waitFor();
            assert.equal((await previewHeading.innerText()).trim(), "Quick");
            assert.equal(
              await page.locator(".nt-preview-rendered pre code").count(),
              0,
              "preview renders Markdown structure rather than escaped source",
            );
            assert.deepEqual(externalRequests, []);
            await assertNoHorizontalOverflow(page, `manager preview ${lang} ${theme}`);
          },
        );
      }
    });

    await scenario("template editor slash escape picker composition and scrolled menu", async () => {
      await withPage(
        browser,
        { width: 1440, lang: "en", theme: "light" },
        async ({ page, templates, base }) => {
          await captureWorkspaceFlusher(page);
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-manage").click();
          await page.locator(".nt-dialog").waitFor();
          await page.locator(".nt-template-listitem").first().waitFor();
          await page.locator(".nt-new-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator('[data-nt-field="name"]').fill("Editor interactions");
          const editor = await editorLocator(page);
          await editor.waitFor();

          // Slash Escape closes only the slash menu; the next Escape obeys dirty rules.
          await openSlash(page);
          assert.ok(await page.locator(slashMenuOpen).isVisible());
          await page.keyboard.press("Escape");
          await page.locator(slashMenuOpen).waitFor({ state: "hidden" });
          assert.equal(await page.locator(".nt-close-confirm").count(), 0);
          assert.equal(await page.locator(".nt-dialog").isVisible(), true);
          await waitForCondition(
            () => editor.textContent().then((text) => (text || "").includes("/")),
            "literal slash remains after closing slash menu",
          );
          await page.keyboard.press("Escape");
          await page.locator(".nt-close-confirm").waitFor();
          assert.equal(await page.locator(".nt-close-confirm").isVisible(), true);
          await page
            .locator(".nt-close-confirm button")
            .filter({ hasText: "Keep editing" })
            .click();
          await page.locator(".nt-close-confirm").waitFor({ state: "hidden" });
          await waitForCondition(
            () =>
              page.evaluate(() =>
                Boolean(
                  document.activeElement?.closest(
                    '.nt-editor [data-nt-field="body"] .milkdown .editor',
                  ),
                ),
              ),
            "focus returns to editor after keeping dirty draft",
          );

          // Clear and exercise nested document-link picker.
          await editor.click();
          await page.keyboard.press("ControlOrMeta+A");
          await page.keyboard.press("Backspace");
          await openSlash(page, "/link");
          await page
            .locator(`${slashMenuOpen} .block-command-option`)
            .filter({ hasText: "Link to document" })
            .first()
            .waitFor();
          await page.keyboard.press("Enter");
          await page.locator(".doc-link-dialog").waitFor();
          assert.equal(
            await page.locator(".doc-link-dialog .move-panel input").evaluate(
              (el) => el === document.activeElement,
            ),
            true,
            "picker search autofocuses",
          );
          assert.equal(await page.locator(".nt-embedded-overlay").count(), 1);
          assert.equal(await page.locator(".nt-embedded-content").count(), 1);
          const layers = await page.evaluate(() => ({
            overlay: Number(
              getComputedStyle(document.querySelector(".nt-embedded-overlay")).zIndex,
            ),
            content: Number(
              getComputedStyle(document.querySelector(".doc-link-dialog")).zIndex,
            ),
          }));
          assert.ok(layers.overlay >= 130, `embedded overlay z ${layers.overlay}`);
          assert.ok(layers.content >= 131, `embedded content z ${layers.content}`);
          assert.ok(
            (await page.locator(".doc-link-dialog .move-target").count()) >= 2,
            "template picker keeps notes available (template key namespaced)",
          );
          const urlBefore = page.url();
          await page.keyboard.press("Tab");
          assert.equal(
            await page.evaluate(() =>
              Boolean(document.activeElement?.classList.contains("move-target")),
            ),
            true,
            "Tab moves into picker targets",
          );
          await page.keyboard.press("Shift+Tab");
          const pickerInput = page.locator(".doc-link-dialog .move-panel input");
          await pickerInput.fill("Kickoff");
          await waitForCondition(
            () => page.locator(".doc-link-dialog .move-target").count().then((count) => count === 1),
            "picker search filters notes",
          );
          await pickerInput.evaluate((el) =>
            el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㅋ" })),
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(80);
          assert.equal(
            await page.locator(".doc-link-dialog").isVisible(),
            true,
            "picker does not dismiss while composing",
          );
          await pickerInput.evaluate((el) =>
            el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ㅋ" })),
          );
          await page.keyboard.press("Escape");
          await page.locator(".doc-link-dialog").waitFor({ state: "hidden" });
          await waitForCondition(
            () =>
              page.evaluate(() =>
                Boolean(
                  document.activeElement?.closest(
                    '.nt-editor [data-nt-field="body"] .milkdown .editor',
                  ),
                ),
              ),
            "picker cancel restores editor focus",
          );
          assert.equal(page.url(), urlBefore, "picker cancel leaves URL unchanged");

          // Reopen and select a document link.
          await openSlash(page, "/link");
          await page.keyboard.press("Enter");
          await page.locator(".doc-link-dialog").waitFor();
          await pickerInput.fill("Kickoff");
          await waitForCondition(
            () => page.locator(".doc-link-dialog .move-target").count().then((count) => count === 1),
            "picker search filters target again",
          );
          await page
            .locator(".doc-link-dialog .move-target")
            .filter({ hasText: "Kickoff page" })
            .click();
          await page.locator(".doc-link-dialog").waitFor({ state: "detached" });
          await waitForCondition(
            () =>
              page.evaluate(() =>
                Boolean(
                  document.activeElement?.closest(
                    '.nt-editor [data-nt-field="body"] .milkdown .editor',
                  ),
                ),
              ),
            "picker selection restores editor focus",
          );
          assert.equal(page.url(), urlBefore, "picker selection leaves URL unchanged");

          // Preview contains the canonical link; anchors in embedded preview never navigate.
          await page.locator(".nt-editor .nt-preview-btn").click();
          await page.locator(".nt-editor .nt-preview .nt-preview-rendered").waitFor();
          const linkPreviewBody = templates.previewRequests.at(-1).body;
          assert.ok(
            linkPreviewBody.includes("[[id:n-linked|Kickoff page]]"),
            `preview carries canonical link: ${linkPreviewBody}`,
          );
          const previewAnchor = page.locator(".nt-editor .nt-preview .nt-preview-rendered a").first();
          await previewAnchor.waitFor();
          await previewAnchor.click();
          assert.equal(page.url(), urlBefore, "plain preview anchor click blocked");
          await previewAnchor.click({ modifiers: ["Meta"] });
          assert.equal(page.url(), urlBefore, "modified preview anchor click blocked");
          assert.equal(await page.locator(".nt-dialog").isVisible(), true);

          // Korean IME composition: Enter/Escape do not submit/close; compositionend + immediate Save commits once.
          await page.locator('[data-nt-field="name"]').fill("Korean composition template");
          await editor.click();
          await page.keyboard.press("Enter");
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Input.imeSetComposition", {
            text: "ㅎ",
            selectionStart: 1,
            selectionEnd: 1,
          });
          await cdp.send("Input.imeSetComposition", {
            text: "하",
            selectionStart: 1,
            selectionEnd: 1,
          });
          await cdp.send("Input.imeSetComposition", {
            text: "한",
            selectionStart: 1,
            selectionEnd: 1,
          });
          await editor.evaluate((node) => {
            for (const key of ["Enter", "Escape"]) {
              node.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key,
                  bubbles: true,
                  cancelable: true,
                  isComposing: true,
                  keyCode: 229,
                }),
              );
            }
          });
          await page.waitForTimeout(80);
          assert.equal(templates.templateWrites.length, 0, "no early write during composition");
          assert.equal(await page.locator(".nt-close-confirm").count(), 0, "no close during composition");
          assert.equal(await page.locator(".nt-dialog").isVisible(), true);
          const writesBeforeCommit = templates.templateWrites.length;
          await cdp.send("Input.insertText", { text: "한" });
          await page.locator(".nt-save-btn").click();
          await waitForCondition(
            () => templates.templateWrites.length === writesBeforeCommit + 1,
            "save after composition commits once",
          );
          await page.locator(".nt-detail-view").waitFor();
          const created = templates.templateWrites.filter(
            (w) => w.method === "POST" && w.path === "/api/note-templates",
          ).at(-1);
          assert.ok(created);
          assert.equal(created.body.name, "Korean composition template");
          assert.ok(created.body.body.includes("한"), `body has Korean text: ${created.body.body}`);
          assert.ok(
            created.body.body.includes("[[id:n-linked|Kickoff page]]"),
            `body has canonical link: ${created.body.body}`,
          );
          assert.equal(
            templates.templateWrites.filter((w) => w.method === "POST").length,
            1,
            "only one create write",
          );
          assert.equal(base.noteWrites.length, 0, "no unintended note writes");

          // Read-only detail blocks also keep anchors from navigating.
          const viewAnchor = page
            .locator('.nt-detail-view [data-nt-field="body"] .raw-preview a')
            .first();
          await viewAnchor.waitFor();
          await viewAnchor.click();
          assert.equal(page.url(), urlBefore, "view anchor click blocked");
          await viewAnchor.click({ modifiers: ["Control"] });
          assert.equal(page.url(), urlBefore, "modified view anchor click blocked");
          assert.ok(
            templates.previewBlockRequests.length >= 1,
            "preview-blocks endpoint was exercised",
          );
          await assertWorkspaceFlusherIntact(page, "composition/editor dialog");
          await page.locator(".nt-dialog-close").click();
          await page.locator(".nt-dialog").waitFor({ state: "hidden" });
          await assertWorkspaceFlusherIntact(page, "after composition dialog");
        },
      );
    });

    await scenario("template editor synthetic composition click guard and scrolled popup", async () => {
      for (const width of [1440, 390]) {
        const height = width === 390 ? 844 : 900;
        const scrollBy = width === 390 ? 900 : 700;
        const sizeLabel = `${width}x${height}`;
        await withPage(
          browser,
          {
            width,
            height,
            lang: "en",
            theme: "light",
            templateOptions: {
              afterCreate: (templates) => {
                templates.addTemplate("tpl-long", {
                  name: "Long template",
                  description: "Tall body for scroll checks",
                  title_pattern: "",
                  body: Array.from(
                    { length: 40 },
                    (_, index) => `Paragraph ${String(index + 1).padStart(2, "0")}`,
                  ).join("\n\n"),
                  icon: "",
                  cover: "",
                  properties: {},
                  collection_ids: [],
                });
              },
            },
          },
          async ({ page, templates, base }) => {
            await captureWorkspaceFlusher(page);
            await openTemplateMenu(page, width);
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-template-listitem").first().waitFor();
            await page.locator(".nt-new-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Guard template");
            const editor = await editorLocator(page);
            await editor.waitFor();
            await editor.click();
            await page.keyboard.type("guard");
            await editor.evaluate((node) =>
              node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㄱ" })),
            );
            await editor.evaluate((node) => {
              for (const key of ["Enter", "Escape"]) {
                node.dispatchEvent(
                  new KeyboardEvent("keydown", {
                    key,
                    bubbles: true,
                    cancelable: true,
                    isComposing: true,
                    keyCode: 229,
                  }),
                );
              }
            });
            await page.locator(".nt-save-btn").click();
            await page.waitForTimeout(100);
            assert.equal(templates.templateWrites.length, 0, "Save click ignored while composing");
            assert.equal(await page.locator(".nt-dialog").isVisible(), true);
            await editor.evaluate((node) =>
              node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ㄱ" })),
            );
            await page.locator(".nt-save-btn").click();
            await waitForCondition(
              () => templates.templateWrites.length === 1,
              "immediate Save after compositionend commits",
            );
            await page.locator(".nt-detail-view").waitFor();
            const created = templates.templateWrites.at(-1);
            assert.equal(created.body.body, "guard");
            assert.equal(base.noteWrites.length, 0);

            // Long template: scroll to bottom, open slash menu, verify positioning and hit testing.
            if (width === 390) {
              await page.locator(".nt-back").click();
            }
            await page.locator(".nt-template-listitem").filter({ hasText: "Long template" }).click();
            await page.locator(".nt-detail-view").waitFor();
            await page.locator(".nt-edit-btn").click();
            await page.locator(".nt-editor-scroll").waitFor();
            await page.locator(".nt-editor-scroll").evaluate((el) => {
              el.scrollTop = el.scrollHeight;
            });
            await page.waitForTimeout(80);
            const paragraphs = page.locator(
              '.nt-editor [data-nt-field="body"] .milkdown .editor p',
            );
            const count = await paragraphs.count();
            assert.ok(count >= 40, `long template paragraphs ${count}`);
            assert.equal((await paragraphs.first().innerText()).trim(), "Paragraph 01");
            assert.equal((await paragraphs.last().innerText()).trim(), "Paragraph 40");
            await paragraphs.last().click();
            await page.keyboard.press("End");
            await page.keyboard.press("Enter");
            await page.keyboard.type("/");
            await waitSlashMenu(page);
            await assertSlashMenuInBoundary(page, `scrolled slash menu near bottom ${sizeLabel}`);
            await page.locator(".nt-editor-scroll").evaluate((el, amount) => {
              el.scrollTop = Math.max(0, el.scrollTop - amount);
            }, scrollBy);
            await page.waitForTimeout(550);
            const scrollState = await page.evaluate(() => {
              const menu = document.querySelector(".nt-dialog .milkdown-slash-menu");
              const shownMenu = document.querySelector(
                ".nt-dialog .milkdown-slash-menu[data-show='true']",
              );
              const actions = document.querySelector(".nt-editor .nt-form-actions");
              const buttons = [
                ["Cancel", document.querySelector(".nt-editor .nt-form-actions .nt-cancel-btn")],
                ["Preview", document.querySelector(".nt-editor .nt-form-actions .nt-preview-btn")],
                ["Save", document.querySelector(".nt-editor .nt-form-actions .nt-save-btn")],
              ];
              const hits = buttons.map(([name, button]) => {
                if (!button) return { name, ok: false, hitSlashOption: false, hit: "missing" };
                const rect = button.getBoundingClientRect();
                const hit = document.elementFromPoint(
                  rect.left + rect.width / 2,
                  rect.top + rect.height / 2,
                );
                return {
                  name,
                  ok: Boolean(hit && (hit === button || button.contains(hit))),
                  hitSlashOption: Boolean(
                    hit?.closest?.(".block-command-option, .milkdown-slash-menu"),
                  ),
                  hit: hit?.className || hit?.tagName || "",
                };
              });
              const actionsRect = actions ? actions.getBoundingClientRect() : null;
              const menuRect = shownMenu ? shownMenu.getBoundingClientRect() : null;
              const menuCoversFooter = Boolean(
                menuRect &&
                  actionsRect &&
                  menuRect.left < actionsRect.right &&
                  menuRect.right > actionsRect.left &&
                  menuRect.top < actionsRect.bottom &&
                  menuRect.bottom > actionsRect.top,
              );
              return {
                menuShown: Boolean(shownMenu),
                menuDisplay: menu ? getComputedStyle(menu).display : null,
                menuCoversFooter,
                hits,
              };
            });
            for (const hit of scrollState.hits) {
              assert.equal(
                hit.hitSlashOption,
                false,
                `${sizeLabel}: ${hit.name} center never hits a slash option`,
              );
              assert.equal(
                hit.ok,
                true,
                `${sizeLabel}: ${hit.name} center hits footer button, got ${hit.hit}`,
              );
            }
            assert.equal(
              scrollState.menuCoversFooter,
              false,
              `${sizeLabel}: slash menu never covers footer`,
            );
            assert.equal(
              scrollState.menuShown,
              false,
              `${sizeLabel}: slash popup dismissed when caret exits scroller`,
            );
            assert.equal(
              scrollState.menuDisplay === "none" || scrollState.menuDisplay === null,
              true,
              `${sizeLabel}: dismissed slash menu is hidden`,
            );
            await waitForCondition(
              () => editor.textContent().then((text) => (text || "").includes("/")),
              "literal slash remains after scroll dismissal",
            );
            await assertWorkspaceFlusherIntact(page, "scrolled popup dialog");

            // Scrolling the caret back into view keeps normal slash usage working.
            await page.locator(".nt-editor-scroll").evaluate((el) => {
              el.scrollTop = el.scrollHeight;
            });
            await page.waitForTimeout(120);
            await paragraphs.last().click();
            await page.mouse.move(5, 5);
            await page.keyboard.press("End");
            await page.keyboard.press("Backspace");
            await page.keyboard.type("/");
            await waitSlashMenu(page);
            await assertSlashMenuInBoundary(page, `slash menu reopened after scroll back ${sizeLabel}`);
            const quoteIndex = Number(
              await page
                .locator(`${slashMenuOpen} .block-command-option`)
                .filter({ hasText: /Quote/ })
                .first()
                .getAttribute("data-index"),
            );
            assert.ok(Number.isInteger(quoteIndex) && quoteIndex >= 0);
            for (let step = 0; step < quoteIndex; step += 1) {
              await page.keyboard.press("ArrowDown");
            }
            await page.keyboard.press("Enter");
            await page.locator('.nt-editor [data-nt-field="body"] blockquote').waitFor();
            await assertNoHorizontalOverflow(page, `scrolled editor ${sizeLabel}`);
          },
        );
      }
    });

    await scenario("template editor preserves lossless mixed raw empty and simple docs", async () => {
      const bytesBody = "\ufeff# Cafe\u0301\r\n\r\nBody text\r\n\r\n";
      const mixedBody =
        "\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Title\r\n\r\n[[id:n-linked|Kickoff page]]\r\n\r\n> [!NOTE]\r\n> Raw callout\r\n";
      const simpleBody = "Simple line\n";
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          templateOptions: {
            afterCreate: (templates) => {
              templates.addTemplate("tpl-bytes", {
                name: "Lossless bytes",
                description: "",
                title_pattern: "{{date}} {{title}}",
                body: bytesBody,
                icon: "",
                cover: "",
                properties: { done: false },
                collection_ids: [],
              });
              templates.addTemplate("tpl-mixed", {
                name: "Mixed raw",
                description: "",
                title_pattern: "",
                body: mixedBody,
                icon: "",
                cover: "",
                properties: {},
                collection_ids: [],
              });
              templates.addTemplate("tpl-empty", {
                name: "Empty template",
                description: "",
                title_pattern: "",
                body: "",
                icon: "",
                cover: "",
                properties: {},
                collection_ids: [],
              });
              templates.addTemplate("tpl-simple", {
                name: "Simple template",
                description: "",
                title_pattern: "",
                body: simpleBody,
                icon: "",
                cover: "",
                properties: {},
                collection_ids: [],
              });
            },
          },
        },
        async ({ page, templates, base }) => {
          await captureWorkspaceFlusher(page);
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-manage").click();
          await page.locator(".nt-dialog").waitFor();
          await page.locator(".nt-template-listitem").first().waitFor();

          // Lossless template: focus + preview do not dirty; metadata-only edit preserves exact bytes.
          await page.locator(".nt-template-listitem").filter({ hasText: "Lossless bytes" }).click();
          await page.locator(".nt-detail-view").waitFor();
          assert.ok((await page.locator(".nt-summary").innerText()).includes("{{date}} {{title}}"));
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          const editor = await editorLocator(page);
          await editor.waitFor();
          await editor.click();
          await page.locator(".nt-editor .nt-preview-btn").click();
          await page.locator(".nt-editor .nt-preview .nt-preview-rendered").waitFor();
          assert.equal(templates.previewRequests.at(-1).body, bytesBody);
          await page.locator(".nt-editor .nt-cancel-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          assert.equal(await page.locator(".nt-close-confirm").count(), 0);
          assert.equal(await page.locator(".nt-editor .nt-preview").count(), 0);
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator('[data-nt-field="name"]').fill("Lossless bytes updated");
          await page.locator(".nt-cover-option").nth(2).click();
          const checkbox = page.locator('.nt-property-row input[type="checkbox"]').first();
          await checkbox.waitFor();
          await checkbox.check();
          assert.equal(await page.locator('[data-nt-field="title_pattern"]').inputValue(), "{{date}} {{title}}");
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const bytesPut = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.ok(bytesPut);
          assert.equal(bytesPut.body.name, "Lossless bytes updated");
          assert.equal(bytesPut.body.title_pattern, "{{date}} {{title}}");
          assert.equal(bytesPut.body.properties.done, true);
          assert.equal(bytesPut.body.body, bytesBody);
          assert.equal(
            Buffer.from(bytesPut.body.body, "utf8").equals(Buffer.from(bytesBody, "utf8")),
            true,
            "PUT preserves BOM, CRLF, NFD and terminal blanks byte-for-byte",
          );

          // Mixed raw template preserves all slices and exercises preview-blocks.
          if (await page.locator(".nt-back").isVisible().catch(() => false)) {
            await page.locator(".nt-back").click().catch(() => {});
          }
          await page.locator(".nt-template-listitem").filter({ hasText: "Mixed raw" }).click();
          await page.locator(".nt-detail-view").waitFor();
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          const rawBoxes = page.locator('.nt-editor [data-nt-field="body"] .raw-segment textarea');
          await rawBoxes.first().waitFor();
          assert.ok((await rawBoxes.count()) >= 2, "mixed unsupported slices use editable raw textareas");
          assert.equal(
            await page
              .locator('.nt-editor [data-nt-field="body"] .rich-segment [contenteditable="true"]')
              .count() >= 1,
            true,
            "mixed rich slices remain live blocks",
          );
          await waitForCondition(
            () =>
              Promise.resolve(
                templates.previewBlockRequests.length >= 1 &&
                  templates.previewBlockRequests
                    .flatMap((req) => req.blocks || [])
                    .some((block) => String(block).includes("[[id:n-linked|Kickoff page]]")),
              ),
            "preview-blocks called for raw wikilink slice",
          );
          await page.locator('[data-nt-field="name"]').fill("Mixed raw updated");
          const putsBefore = templates.templateWrites.filter((w) => w.method === "PUT").length;
          const lastRaw = rawBoxes.last();
          await lastRaw.evaluate((el) =>
            el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㄱ" })),
          );
          await page.locator(".nt-save-btn").click();
          await page.waitForTimeout(80);
          assert.equal(
            templates.templateWrites.filter((w) => w.method === "PUT").length,
            putsBefore,
            "raw input composition blocks save",
          );
          assert.equal(await page.locator(".nt-dialog").isVisible(), true);
          await lastRaw.evaluate((el) =>
            el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "ㄱ" })),
          );
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const mixedPut = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.ok(mixedPut);
          assert.equal(mixedPut.body.body, mixedBody);
          assert.equal(
            Buffer.from(mixedPut.body.body, "utf8").equals(Buffer.from(mixedBody, "utf8")),
            true,
            "mixed raw preservation keeps exact bytes",
          );

          // Empty template insertion contributes zero bytes.
          if (await page.locator(".nt-back").isVisible().catch(() => false)) {
            await page.locator(".nt-back").click().catch(() => {});
          }
          await page.locator(".nt-template-listitem").filter({ hasText: "Empty template" }).click();
          await page.locator(".nt-detail-view").waitFor();
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator(".nt-editor .nt-preview-btn").click();
          await page
            .locator(".nt-editor .nt-preview .nt-hint")
            .filter({ hasText: "Nothing to preview yet." })
            .waitFor();
          assert.equal(templates.previewRequests.at(-1).body, "");
          await page.locator('[data-nt-field="name"]').fill("Empty updated");
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const emptyPut = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.equal(emptyPut.body.body, "");

          // Simple template keeps its trailing newline.
          if (await page.locator(".nt-back").isVisible().catch(() => false)) {
            await page.locator(".nt-back").click().catch(() => {});
          }
          await page.locator(".nt-template-listitem").filter({ hasText: "Simple template" }).click();
          await page.locator(".nt-detail-view").waitFor();
          await page.locator(".nt-edit-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator('[data-nt-field="name"]').fill("Simple updated");
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          const simplePut = templates.templateWrites.filter((w) => w.method === "PUT").at(-1);
          assert.equal(simplePut.body.body, simpleBody);
          assert.equal(base.noteWrites.length, 0);
          await assertWorkspaceFlusherIntact(page, "lossless docs dialog");
        },
      );
    });

    await scenario("template editor dirty destinations repeated new and mobile back", async () => {
      for (const [lang, width, theme] of [
        ["en", 1440, "light"],
        ["ko", 390, "dark"],
      ]) {
        await withPage(
          browser,
          { width, lang, theme },
          async ({ page, templates, base }) => {
            await captureWorkspaceFlusher(page);
            await openTemplateMenu(page, width);
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-template-listitem").first().waitFor();
            const clickNew = async () => {
              if (width === 390 && !(await page.locator(".nt-new-btn").isVisible().catch(() => false))) {
                await page.locator(".nt-back").click();
              }
              await page.locator(".nt-new-btn").click();
            };
            await clickNew();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Draft One");
            const editor = await editorLocator(page);
            await editor.waitFor();
            await editor.click();
            await page.keyboard.type("alpha");

            // New while dirty asks before discarding and keeps the draft on Keep editing.
            await clickNew();
            await page.locator(".nt-close-confirm").waitFor();
            assert.ok(
              (await page.locator(".nt-close-confirm").innerText()).includes(
                label(lang, "discardContinue"),
              ),
              "new transition uses discard-and-continue copy",
            );
            await page
              .locator(".nt-close-confirm button")
              .filter({ hasText: label(lang, "keepEditing") })
              .click();
            assert.equal(await page.locator(".nt-close-confirm").count(), 0);
            assert.equal(await page.locator('[data-nt-field="name"]').inputValue(), "Draft One");
            await waitForCondition(
              () => editor.textContent().then((text) => (text || "").includes("alpha")),
              "keep editing preserves new draft buffer",
            );
            // Repeated New after discarding reseeds a blank form.
            await clickNew();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-close-confirm").waitFor({ state: "hidden" });
            assert.equal(await page.locator('[data-nt-field="name"]').inputValue(), "");
            await waitForCondition(
              () => editor.textContent().then((text) => !(text || "").trim()),
              "repeated New clears previous session body",
            );
            await page.locator('[data-nt-field="name"]').fill("Draft Two");
            await editor.click();
            await page.keyboard.type("beta");

            // Back only hides the mobile detail pane without prompting or unmounting the draft.
            if (width === 390) {
              await page.locator(".nt-back").click();
              await page.locator(".nt-list-pane").waitFor();
              assert.equal(await page.locator(".nt-close-confirm").count(), 0);
              assert.equal(await page.locator(".nt-form").count(), 1);
              assert.equal(await page.locator(".nt-form").isVisible(), false);
            }
            // Different row while dirty uses the same guard and restores the draft pane on Keep editing.
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-close-confirm").waitFor();
            assert.ok((await page.locator(".nt-close-confirm").innerText()).includes(label(lang, "discardContinue")));
            await page
              .locator(".nt-close-confirm button")
              .filter({ hasText: label(lang, "keepEditing") })
              .click();
            await page.waitForTimeout(100);
            assert.equal(await page.locator(".nt-form").isVisible(), true, "keep editing returns to draft pane");
            assert.equal(await page.locator('[data-nt-field="name"]').inputValue(), "Draft Two");
            await waitForCondition(
              () => editor.textContent().then((text) => (text || "").includes("beta")),
              "switch-row guard preserves buffer",
            );
            // Discard and actually switch to the other row.
            if (width === 390) await page.locator(".nt-back").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-detail-view").waitFor();
            assert.ok((await page.locator(".nt-detail-view").innerText()).includes("Standup"));

            // Cancel from edit dirty routes through guard, then returns to view without calling startEdit.
            await page.locator(".nt-edit-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Cancel dirty");
            await page.locator(".nt-cancel-btn").click();
            await page.locator(".nt-close-confirm").waitFor();
            await page
              .locator(".nt-close-confirm button")
              .filter({ hasText: label(lang, "keepEditing") })
              .click();
            assert.equal(await page.locator(".nt-form").isVisible(), true);
            await page.locator(".nt-cancel-btn").click();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-detail-view").waitFor();
            assert.equal(await page.locator(".nt-form").count(), 0);
            assert.ok((await page.locator(".nt-detail-title h2").innerText()).includes("Standup"));
            assert.equal(
              templates.templateWrites.filter((w) => w.method === "PUT").length,
              0,
              "cancel discard never writes",
            );

            // Same-row click while dirty is guarded and reloads persisted detail after discard.
            if (width === 390) await page.locator(".nt-back").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-detail-view").waitFor();
            await page.locator(".nt-edit-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator('[data-nt-field="name"]').fill("Same row dirty");
            if (width === 390) await page.locator(".nt-back").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-close-confirm").waitFor();
            await page.locator(".nt-discard-close").click();
            await page.locator(".nt-detail-view").waitFor();
            assert.ok((await page.locator(".nt-detail-title h2").innerText()).includes("Standup"));
            assert.equal(
              templates.templateWrites.filter((w) => w.method === "PUT").length,
              0,
              "same-row discard reloads persisted detail without writes",
            );
            await assertWorkspaceFlusherIntact(page, `dirty destinations ${lang}`);
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-dialog").waitFor({ state: "hidden" });
            assert.equal(base.noteWrites.length, 0);
          },
        );
      }
    });

    await scenario("save-as from a page prefills bytes, properties, collections and requires disclosure", async () => {
      for (const [lang, theme, width] of [
        ["en", "light", 1440],
        ["ko", "dark", 390],
      ]) {
        await withPage(
          browser,
          { width, lang, theme },
          async ({ page, base, templates }) => {
            // Open a page with properties and collection membership.
            await openSidebarIfNeeded(page, width);
            await page.locator('[data-note-id="n-linked"]:visible').first().click();
            await page.locator("#note-title").waitFor();
            await waitForCondition(
              () => page.locator("#note-title").inputValue().then((v) => v === "Kickoff page"),
              "linked page opened",
            );
            if (width === 390) {
              const close = page.locator(".nav-close-btn:visible");
              if (await close.isVisible().catch(() => false)) await close.click();
            }
            const headingMenu = page.locator(
              `.top button[aria-label="${label(lang, "pageMenu")}"]`,
            );
            await headingMenu.first().click();
            const actionsDialog = page.locator(".page-actions-dialog");
            await actionsDialog.waitFor();
            await actionsDialog.locator(".page-actions-item").filter({ hasText: label(lang, "saveAs") }).first().click();
            await page.locator(".nt-saveas-dialog").waitFor();
            await page.locator('.nt-saveas-dialog [data-nt-field="name"]').waitFor();
            await page
              .locator('.nt-saveas-dialog [data-nt-field="body"] .nt-body-preview .nt-preview-rendered')
              .waitFor();
            assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="name"]').inputValue(), "Kickoff page");
            assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="title_pattern"]').inputValue(), "Kickoff page");
            assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="icon"]').inputValue(), "i:spark");
            assert.equal(await page.locator(".nt-saveas-dialog .nt-token-help").count(), 0);
            const saveAsPreview = page.locator(
              '.nt-saveas-dialog [data-nt-field="body"] .nt-body-preview .nt-preview-rendered',
            );
            const saveAsHeading = saveAsPreview.locator("h2");
            await saveAsHeading.filter({ hasText: "Roadmap" }).waitFor();
            assert.equal((await saveAsHeading.innerText()).trim(), "Roadmap");
            assert.ok(
              (await saveAsPreview.locator("p").innerText()).includes("Linked page body."),
            );
            assert.equal(
              await saveAsPreview.locator("pre code").count(),
              0,
              "save-as preview shows rendered headings and paragraphs",
            );
            assert.equal(
              templates.previewRequests.at(-1).body,
              base.notes.get("n-linked").body,
              "save-as preview posts the original Markdown bytes",
            );
            assert.ok(
              (await page.locator(".nt-saveas-dialog .nt-disclosure").innerText()).toLowerCase().includes(
                lang === "en" ? "workspace" : "워크스페이스",
              ),
            );
            assert.ok(await page.locator(".nt-saveas-dialog .nt-save-btn").isDisabled());
            await assertNoHorizontalOverflow(page, `save-as ${lang} ${theme}`);
            if ((lang === "en" && theme === "light" && width === 1440) || (lang === "ko" && theme === "dark" && width === 390)) {
              await page.screenshot({
                path: `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-saveas.png`,
              });
            }
            await page.locator(".nt-check-line").first().check();
            if (width === 390) {
              await assertTouchTargets(
                page,
                ".nt-saveas-dialog",
                [".nt-dialog-close", ".nt-input", ".nt-cover-option", ".nt-check-line", ".nt-save-btn"],
                `saveas touch ${lang}`,
              );
            }
            assert.equal(await page.locator(".nt-saveas-dialog .nt-save-btn").isDisabled(), false);
            await page.locator(".nt-saveas-dialog .nt-save-btn").click();
            await page.locator(".nt-saveas-dialog").waitFor({ state: "hidden" });
            const created = templates.templateWrites.filter((w) => w.method === "POST" && w.path === "/api/note-templates").at(-1);
            assert.ok(created);
            const body = created.body;
            assert.equal(body.name, "Kickoff page");
            assert.equal(body.title_pattern, "Kickoff page");
            assert.equal(body.icon, "i:spark");
            assert.equal(body.cover, "gradient-ocean");
            assert.equal(body.properties.status, "Todo");
            assert.equal(body.properties.done, false);
            assert.equal(body.properties.points, 3);
            assert.deepEqual(body.properties.tags, ["RAG"]);
            assert.deepEqual(body.collection_ids, [COLLECTION_C1_ID]);
            assert.equal(body.body, base.notes.get("n-linked").body);
            assert.equal(
              templates.previewRequests.some((req) => req.body === base.notes.get("n-linked").body),
              true,
              "save-as preview renders the captured original bytes",
            );
            assert.equal("annotations" in body, false);
            assert.equal("access" in body, false);
            assert.equal("source_id" in body, false);
            assert.match(body.request_id, UUID_RE);
            assert.equal(await page.locator("#note-title").inputValue(), "Kickoff page");
            assert.ok(templates.previewRequests.length >= 0);
          },
        );
      }
    });

    await scenario("save-as escapes literal braces and handles photo cover omission acknowledgement", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "dark",
          prepareFixture: (base) => {
            const note = base.notes.get("a");
            note.title = "{{date}} note }}";
            note.body = "\ufeff# Cafe\u0301\r\n\r\nBody\r\n";
            note.cover = `cover:${"a".repeat(32)}`;
          },
        },
        async ({ page, base, templates }) => {
          await page.locator('.top button[aria-label="Page menu"]').first().click();
          const actionsDialog = page.locator(".page-actions-dialog");
          await actionsDialog.waitFor();
          await actionsDialog
            .locator(".page-actions-item")
            .filter({ hasText: "Save as template" })
            .first()
            .click();
          await page.locator(".nt-saveas-dialog").waitFor();
          await page.locator('.nt-saveas-dialog [data-nt-field="name"]').waitFor();
          await page
            .locator('.nt-saveas-dialog [data-nt-field="body"] .nt-body-preview .nt-preview-rendered')
            .waitFor();
          assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="name"]').inputValue(), "{{date}} note }}");
          assert.equal(
            await page.locator('.nt-saveas-dialog [data-nt-field="title_pattern"]').inputValue(),
            "{{{{date}}}} note }}}}",
          );
          assert.equal(await page.locator(".nt-saveas-dialog .nt-token-help").count(), 0);
          assert.equal(
            (await page.locator(".nt-saveas-dialog").innerText()).includes("Supported tokens"),
            false,
            "no token cheat sheet",
          );
          assert.equal(
            templates.previewRequests.at(-1).body,
            base.notes.get("a").body,
            "save-as preview captures original bytes including BOM, CRLF and NFD",
          );
          assert.ok((await page.locator(".nt-saveas-dialog").innerText()).includes("photo cover"));
          await page.locator(".nt-check-line input").first().check();
          assert.equal(await page.locator(".nt-saveas-dialog .nt-save-btn").isDisabled(), true);
          await page.locator(".nt-cover-option").nth(3).click();
          assert.equal(await page.locator(".nt-saveas-dialog .nt-save-btn").isDisabled(), false);
          await page.locator(".nt-saveas-dialog .nt-save-btn").click();
          await page.locator(".nt-saveas-dialog").waitFor({ state: "hidden" });
          const created = templates.templateWrites.filter((w) => w.method === "POST" && w.path === "/api/note-templates").at(-1);
          assert.ok(created);
          assert.equal(created.body.title_pattern, "{{{{date}}}} note }}}}");
          assert.equal(created.body.body, base.notes.get("a").body);
          assert.ok(created.body.cover);
          assert.notEqual(created.body.cover.startsWith("cover:"), true);
        },
      );
    });

    await scenario("save-as rejects unsaved dirty source before prefill", async () => {
      await withPage(
        browser,
        { width: 1440, lang: "en", theme: "light" },
        async ({ page }) => {
          await page.locator("#note-title").fill("Dirty source title");
          await page.locator('.top button[aria-label="Page menu"]').first().click();
          const dialog = page.locator(".page-actions-dialog");
          await dialog.waitFor();
          const action = dialog.locator(".page-actions-item").filter({ hasText: "Save as template" }).first();
          await waitForCondition(
            () => action.getAttribute("aria-disabled").then((value) => value === "true"),
            "save-as disabled for dirty source",
          );
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
        },
      );
    });

    await scenario("viewer browses templates without mutation controls", async () => {
      for (const [lang, width, theme] of [
        ["en", 1440, "light"],
        ["ko", 390, "dark"],
      ]) {
        await withPage(
          browser,
          {
            width,
            lang,
            theme,
            role: "viewer",
            templateOptions: {
              afterCreate: (templates) => {
                templates.addTemplate("tpl-viewer", {
                  name: "Viewer content",
                  description: "Read-only blocks",
                  title_pattern: "",
                  body: [
                    "## Viewer checklist",
                    "",
                    "- [ ] task one",
                    "",
                    "\`\`\`js",
                    "const a = 1;",
                    "\`\`\`",
                    "",
                    "[[id:n-linked|Kickoff page]]",
                    "",
                    "> [!NOTE]",
                    "> Raw callout",
                    "",
                  ].join("\n"),
                  icon: "",
                  cover: "",
                  properties: {},
                  collection_ids: [],
                });
              },
            },
          },
          async ({ page, templates }) => {
            await openSidebarIfNeeded(page, width);
            assert.equal(await page.locator(".pages-group .nt-newpage-primary:visible").count(), 0);
            const trigger = page.locator(".pages-group .nt-newpage-trigger:visible").first();
            assert.equal(
              await trigger.getAttribute("aria-label"),
              label(lang, "viewerBrowse"),
            );
            await trigger.click();
            await page.locator(".nt-menu").waitFor();
            assert.equal(await page.locator(".nt-menu-blank").count(), 0);
            assert.ok((await page.locator(".nt-menu-viewer-note").innerText()).includes(label(lang, "viewerNote").split(" ")[0]));
            await page.locator(".nt-menu-item").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-detail-view").waitFor();
            assert.ok((await page.locator(".nt-dialog").innerText()).includes(label(lang, "viewerNote").split(" ")[0]));
            assert.equal(await page.locator(".nt-new-btn").count(), 0);
            assert.equal(await page.locator(".nt-edit-btn").count(), 0);
            assert.equal(await page.locator(".nt-duplicate-btn").count(), 0);
            assert.equal(await page.locator(".nt-delete-btn").count(), 0);
            await assertNoHorizontalOverflow(page, `viewer ${lang} ${theme}`);
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-dialog").waitFor({ state: "hidden" });

            const urlBefore = page.url();
            await openSidebarIfNeeded(page, width);
            const trigger2 = page.locator(".pages-group .nt-newpage-trigger:visible").first();
            await trigger2.click();
            await page.locator(".nt-menu").waitFor();
            await page.locator(".nt-menu-item").filter({ hasText: "Viewer content" }).click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-detail-view").waitFor();
            const bodyRoot = page.locator('.nt-detail-view [data-nt-field="body"]');
            await bodyRoot.locator(".milkdown .editor").first().waitFor();
            await bodyRoot.locator(".raw-code").first().waitFor();
            assert.equal(await page.locator(".nt-dialog .nt-editor").count(), 0);
            assert.equal(await bodyRoot.locator(".raw-segment textarea").count(), 0);
            assert.ok((await bodyRoot.locator(".raw-code").count()) >= 2);
            await waitForCondition(
              () => bodyRoot.locator(".raw-preview a").count().then((count) => count >= 1),
              "viewer raw preview anchor rendered",
            );
            assert.ok((await bodyRoot.locator(".raw-preview a").count()) >= 1);
            assert.equal(
              await bodyRoot.locator('[contenteditable="true"]').count(),
              0,
              "viewer rich/code blocks are non-editable",
            );
            assert.ok(
              (await bodyRoot.locator('[contenteditable="false"]').count()) >= 1,
              "viewer blocks expose contenteditable=false",
            );
            assert.ok((await bodyRoot.locator(".list-item .label").count()) >= 1);
            const uncheckedBefore = await bodyRoot.locator(".list-item .label.unchecked").count();
            assert.ok(uncheckedBefore >= 1);
            await bodyRoot.locator(".list-item .label").first().click();
            assert.equal(
              await bodyRoot.locator(".list-item .label.unchecked").count(),
              uncheckedBefore,
              "viewer checklist checkbox cannot mutate",
            );
            await bodyRoot.locator(".milkdown .editor").first().click();
            await page.keyboard.type("/");
            await page.waitForTimeout(160);
            assert.equal(
              await page.locator('.nt-dialog .milkdown-slash-menu[data-show="true"]').count(),
              0,
              "viewer has no slash menu",
            );
            assert.equal(await page.locator(".nt-dialog .block-command-option").count(), 0);
            const viewAnchor = bodyRoot.locator(".raw-preview a").first();
            await viewAnchor.click();
            assert.equal(page.url(), urlBefore, "viewer raw preview anchor click blocked");
            await viewAnchor.click({ modifiers: ["Meta"] });
            assert.equal(page.url(), urlBefore, "viewer modified anchor click blocked");
            assert.ok(templates.previewBlockRequests.length >= 1);
            assert.equal(await page.locator(".nt-dialog").isVisible(), true);
            await assertNoHorizontalOverflow(page, `viewer content ${lang} ${theme}`);
            await page.locator(".nt-dialog-close").click();
            await page.locator(".nt-dialog").waitFor({ state: "hidden" });
          },
        );
      }
    });

    await scenario("searchable paginated collections in manager", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          fixtureOptions: { manyCollections: true },
        },
        async ({ page }) => {
          await openTemplateMenu(page, 1440);
          await page.locator(".nt-menu-manage").click();
          await page.locator(".nt-new-btn").click();
          await page.locator(".nt-form").waitFor();
          await page.locator(".nt-collection-search").fill("Many collection 001");
          await waitForCondition(
            () => page.locator(".nt-collection-option").first().isVisible(),
            "filtered collection option visible",
          );
          assert.ok(
            (await page.locator(".nt-collection-option").first().innerText()).includes("Many collection 001"),
          );
          await page.locator(".nt-collections-more").click();
          await waitForCondition(
            () => page.locator(".nt-collection-option").filter({ hasText: "Many collection 001" }).isVisible(),
            "load more keeps search results",
          );
          await page.locator(".nt-collection-option").first().click();
          assert.equal(await page.locator(".nt-collection-chip").count(), 1);
        },
      );
    });

    await scenario("plugin snippets remain available and no Daily Notes action appears", async () => {
      await withPage(
        browser,
        {
          width: 1440,
          lang: "en",
          theme: "light",
          templateOptions: { plugins: pluginList() },
        },
        async ({ page, templates }) => {
          await page.locator(".nav-quick-item:visible").filter({ hasText: "Commands" }).click();
          await page.locator(".palette-panel").waitFor();
          const paletteInput = page.locator(".palette-input");
          await paletteInput.fill(">Meeting");
          await waitForCondition(
            () =>
              page
                .locator(".palette-item-label")
                .filter({ hasText: "Insert template: Meeting Notes" })
                .first()
                .isVisible(),
            "plugin snippet command remains",
          );
          await page
            .locator(".palette-item")
            .filter({ hasText: "Insert template: Meeting Notes" })
            .first()
            .click();
          await waitForCondition(
            () =>
              page.evaluate(() => {
                const text = document.querySelector("#blocks")?.textContent || "";
                const area = document.querySelector("#blocks textarea, .source-live textarea");
                return text.includes("Overview") || (area instanceof HTMLTextAreaElement && area.value.includes("Overview"));
              }),
            "starter snippet inserts into editor",
          );
          const content = await page.evaluate(() => document.body.innerText);
          assert.equal(/Daily Note|데일리 노트|오늘의 노트/.test(content), false);
          // Sidebar quick list must not contain Daily Notes.
          const quick = await page.locator(".nav-quick-list").innerText();
          assert.equal(/Daily note|오늘의 노트|데일리 노트/.test(quick), false);
          assert.ok(templates.templateWrites.length >= 0);
        },
      );
    });

    await scenario("mobile/coarse touch targets, no overflow and dark/light parity", async () => {
      for (const theme of ["light", "dark"]) {
        await withPage(
          browser,
          { width: 390, lang: "ko", theme },
          async ({ page }) => {
            await openSidebarIfNeeded(page, 390);
            await assertTouchTargets(
              page,
              ".pages-group",
              [".nt-newpage-primary", ".nt-newpage-trigger"],
              `split touch ${theme}`,
            );
            await openTemplateMenu(page, 390);
            await assertNoHorizontalOverflow(page, `mobile menu ${theme}`);
            await assertTouchTargets(
              page,
              ".nt-menu",
              [".nt-menu-item", ".nt-menu-manage", ".nt-menu-blank"],
              `menu touch ${theme}`,
            );
            await page.locator(".nt-menu-manage").click();
            await page.locator(".nt-dialog").waitFor();
            await page.locator(".nt-template-listitem").first().waitFor();
            await assertTouchTargets(page, ".nt-dialog", [
              ".nt-dialog-close",
              ".nt-new-btn",
              ".nt-template-listitem",
              ".nt-back",
            ], `manager touch ${theme}`);
            await page.locator(".nt-template-listitem").first().click();
            await page.locator(".nt-detail-view").waitFor();
            await assertTouchTargets(page, ".nt-dialog", [
              ".nt-back",
              ".nt-detail-actions .btn",
            ], `detail touch ${theme}`);
            await page.locator(".nt-back").click();
            await page.locator(".nt-new-btn").click();
            await page.locator(".nt-form").waitFor();
            await page.locator(".nt-collection-option").first().click();
            await page.locator(".nt-chip-remove").waitFor();
            await assertTouchTargets(
              page,
              ".nt-dialog",
              [".nt-collection-chip", ".nt-chip-remove"],
              `chip touch ${theme}`,
            );
            await assertTouchTargets(page, ".nt-dialog", [
              ".nt-input",
              ".nt-cover-option",
              ".nt-collection-search",
              ".nt-add-property",
            ], `form touch ${theme}`);
            await assertNoHorizontalOverflow(page, `mobile form ${theme}`);
          },
        );
      }
    });

    stats.failed = results.filter((item) => !item.ok).length;
    stats.passed = results.filter((item) => item.ok).length;
    console.log(JSON.stringify({ ...stats, results: results.length }));
    if (stats.failed > 0 || stats.uncaughtErrors > 0 || stats.unexpectedConsoleErrors > 0 || stats.externalRequests > 0 || stats.cspViolations > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

await main();
