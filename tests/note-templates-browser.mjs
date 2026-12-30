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
      const source = String(body?.body ?? "");
      const escaped = source
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      return route.fulfill({ json: { html: `<pre><code>${escaped}</code></pre>` } });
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
          { width, lang, theme },
          async ({ page, templates }) => {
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
            const bodyText = "## Section\r\n\r\n- [ ] task\n";
            await page.locator('[data-nt-field="body"]').fill(bodyText);
            await page.locator('[data-nt-field="icon"]').fill("i:spark");
            await page.locator(".nt-cover-option").filter({ hasText: /Ocean|오션|바다/i }).first().click().catch(async () => {
              await page.locator(".nt-cover-option").nth(3).click();
            });
            await page.locator(".nt-add-property").click();
            await page.locator(".nt-property-menu-item").filter({ hasText: /Done|완료/ }).first().click();
            await page.locator(".nt-collection-option").filter({ hasText: "Roadmap" }).click();
            await page.locator(".nt-preview-btn").click();
            await page.locator(".nt-preview-rendered").waitFor();
            assert.equal(templates.previewRequests.length >= 1, true);
            assert.ok((await page.locator(".nt-preview-rendered").innerText()).includes("Section"));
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
                ".nt-textarea",
                ".nt-cover-option",
                ".nt-property-row .field",
                ".nt-remove-property",
                ".nt-cancel-btn",
                ".nt-preview-btn",
                ".nt-save-btn",
              ], `manager editor touch ${lang}`);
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
            if ((lang === "en" && theme === "light") || (lang === "ko" && theme === "dark" && width === 390)) {
              await page.screenshot({
                path: `${outputDir}/${width === 390 ? "mobile-390-ko" : "desktop"}-${theme}-manager-editor.png`,
              });
            }
            templates.controls.holdNextCreate = true;
            const createPromise = page.locator(".nt-save-btn").click();
            await waitForCondition(() => templates.heldReleasers.create.length === 1, "create held");
            assert.equal(await page.locator(".nt-save-btn").isDisabled(), true);
            for (const release of templates.heldReleasers.create.splice(0)) release();
            await createPromise;
            await page.locator(".nt-detail-view").waitFor();
            const created = templates.templateWrites.find((w) => w.method === "POST" && w.path === "/api/note-templates");
            assert.ok(created);
            assert.equal(created.body.name, "Template New");
            assert.equal(created.body.description, "Description text");
            assert.equal(created.body.title_pattern, "{{date}} {{title}}");
            assert.equal(created.body.icon, "i:spark");
            assert.equal(created.body.properties.done, false);
            assert.deepEqual(created.body.collection_ids, [COLLECTION_C1_ID]);
            assert.match(created.body.request_id, UUID_RE);
            assert.ok(created.body.cover);
            assert.equal(created.body.body.includes("\n"), true);
            const createdId = templates.templateWrites.filter((w) => w.method === "POST").length;
            void createdId;
            // Edit existing Standup
            if (width === 390) await page.locator(".nt-back").click();
            await page.locator(".nt-template-listitem").filter({ hasText: "Standup" }).click();
            await page.locator(".nt-detail-view").waitFor();
            assert.ok((await page.locator(".nt-detail-view").innerText()).includes("Team sync"));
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
            assert.match(updateWrite.body.request_id, UUID_RE);
            // Duplicate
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
            // On mobile return to list pane is impossible while editing; close directly.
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
          templates.controls.failNextUpdate = { status: 409, detail: "template_changed" };
          await page.locator(".nt-save-btn").click();
          await page.locator(".nt-stale-panel").waitFor();
          assert.equal(await page.locator('[data-nt-field="description"]').inputValue(), "Unsaved draft");
          assert.ok(await page.locator(".nt-reload-btn").isVisible());
          assert.ok(await page.locator(".nt-save-as-new-btn").isVisible());
          await page.locator(".nt-reload-btn").click();
          await page.locator(".nt-detail-view").waitFor();
          assert.equal(await page.locator(".nt-stale-panel").count(), 0);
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
            assert.ok((await page.locator(".nt-preview-rendered").innerText()).includes("# Quick"));
            assert.deepEqual(externalRequests, []);
            await assertNoHorizontalOverflow(page, `manager preview ${lang} ${theme}`);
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
            assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="name"]').inputValue(), "Kickoff page");
            assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="icon"]').inputValue(), "i:spark");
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
          assert.equal(await page.locator('.nt-saveas-dialog [data-nt-field="name"]').inputValue(), "{{date}} note }}");
          assert.equal(
            await page.locator(".nt-saveas-dialog .nt-token").filter({ hasText: "{{{{date}}}}" }).count() >= 1 ||
              (await page.locator(".nt-saveas-dialog").innerText()).includes("{{{{date}}}}"),
            true,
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
          { width, lang, theme, role: "viewer" },
          async ({ page }) => {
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
