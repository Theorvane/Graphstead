import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_TEMPLATE_BODY_BYTES,
  TemplateRuleError,
  escapeTitleLiteral,
  noteToTemplateDraft,
  patternHasTitleToken,
  previewTitleForInstant,
  renderTitlePreview,
  resolvedBrowserTimeZone,
  scanTitlePattern,
  validateTemplateFields,
  validateTemplateProperties,
  validateTitlePatternForSave,
  zonedDateTimeParts,
} from "../frontend/domain/note-templates.ts";
import {
  buildApplyTemplateCommand,
  buildCreateTemplateCommand,
  buildDeleteTemplateCommand,
  buildDuplicateTemplateCommand,
  buildUpdateTemplateCommand,
  createNoteTemplateCommands,
  freshTemplateRequestId,
} from "../frontend/application/note-template-commands.ts";
import { createNoteTemplatesClient } from "../frontend/adapters/web/note-templates-client.ts";
import { COVER_PRESET_IDS, isPresetCover } from "../frontend/domain/cover.ts";
import { PAGE_ACTIONS, resolvePageActions } from "../frontend/domain/page-actions.ts";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";
import { titleOk } from "../frontend/domain/property-values.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cases = JSON.parse(readFileSync(resolve(root, "tests/note-template-cases.json"), "utf8"));

function expectRuleError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TemplateRuleError, `expected TemplateRuleError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("shared grammar vectors match between JSON fixtures and domain renderer", () => {
  for (const item of cases.render_cases) {
    const instant = new Date(item.instant);
    if (item.expected_error === "template_timezone_invalid") {
      expectRuleError(() => zonedDateTimeParts(instant, item.timezone), "template_timezone_invalid");
      continue;
    }
    if (item.expected_error) {
      let parts;
      try {
        parts = zonedDateTimeParts(instant, item.timezone);
      } catch {
        parts = { date: "2000-01-01", time: "00:00" };
      }
      expectRuleError(
        () => renderTitlePreview(item.pattern, { title: item.title, date: parts.date, time: parts.time }),
        item.expected_error,
      );
      continue;
    }
    const parts = zonedDateTimeParts(instant, item.timezone);
    assert.equal(
      renderTitlePreview(item.pattern, { title: item.title, date: parts.date, time: parts.time }),
      item.expected,
      item.name,
    );
  }
  for (const item of cases.escape_cases) {
    assert.equal(escapeTitleLiteral(item.title), item.escaped, item.title);
  }
});

test("scanner is opaque, case-sensitive and rejects unknown or unmatched paired braces", () => {
  assert.deepEqual(scanTitlePattern("a { b } {{date}}"), [
    { kind: "literal", value: "a { b } " },
    { kind: "token", token: "date" },
  ]);
  assert.deepEqual(scanTitlePattern("{{{{date}}}}"), [
    { kind: "literal", value: "{{date}}" },
  ]);
  assert.equal(patternHasTitleToken("{{title}}"), true);
  assert.equal(patternHasTitleToken("{{{{title}}}}"), false);
  assert.equal(patternHasTitleToken("{{DATE}}"), false);
  expectRuleError(() => scanTitlePattern("{{DATE}}"), "template_pattern_invalid");
  expectRuleError(() => scanTitlePattern("{{date"), "template_pattern_invalid");
  expectRuleError(() => scanTitlePattern("date}}"), "template_pattern_invalid");
  assert.equal(
    renderTitlePreview("{{title}} | {{date}}", {
      title: "{{time}} $1 $& {{date}}",
      date: "2026-12-30",
      time: "15:05",
    }),
    "{{time}} $1 $& {{date}} | 2026-12-30",
  );
  assert.equal(
    renderTitlePreview("   ", { title: "Team", date: "2026-12-30", time: "15:05" }),
    "Untitled",
  );
});

test("zoned preview yields UTC, Seoul midnight and DST rollover minutes", () => {
  const instant = new Date("2026-12-30T15:05:00Z");
  assert.deepEqual(zonedDateTimeParts(instant, "UTC"), { date: "2026-12-30", time: "15:05" });
  assert.deepEqual(zonedDateTimeParts(instant, "Asia/Seoul"), {
    date: "2026-12-31",
    time: "00:05",
  });
  const preview = previewTitleForInstant("{{date}} {{time}}", "", instant, "Asia/Seoul");
  assert.equal(preview.title, "2026-12-31 00:05");
  assert.deepEqual(zonedDateTimeParts(new Date("2026-03-08T07:00:00Z"), "America/New_York"), {
    date: "2026-03-08",
    time: "03:00",
  });
  assert.equal(
    previewTitleForInstant("{{date}} {{time}}", "", new Date("2026-03-08T06:59:30Z"), "America/New_York").title,
    "2026-03-08 01:59",
  );
  expectRuleError(() => zonedDateTimeParts(instant, "Mars/Olympus"), "template_timezone_invalid");
  assert.ok(resolvedBrowserTimeZone().length > 0);
});

function def(id, type, options = []) {
  return { id, name: id, type, options, rev: 1 };
}

function baseFields(overrides = {}) {
  return {
    name: "Standup",
    description: "Team sync",
    title_pattern: "{{date}} {{title}}",
    body: "## Agenda\r\n",
    icon: "i:pen",
    cover: "gradient-mist",
    properties: {},
    collection_ids: [],
    ...overrides,
  };
}

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

test("body preserves BOM, CRLF and decomposed Unicode and enforces UTF-8 byte cap", () => {
  const raw = "\ufeff# Cafe\u0301\r\n\r\nuntouched\r\n";
  const valid = validateTemplateFields(baseFields({ body: raw }), []);
  assert.equal(valid.body, raw);
  const exact = validateTemplateFields(baseFields({ body: "a".repeat(MAX_TEMPLATE_BODY_BYTES) }), []);
  assert.equal(exact.body.length, MAX_TEMPLATE_BODY_BYTES);
  expectRuleError(
    () => validateTemplateFields(baseFields({ body: "a".repeat(MAX_TEMPLATE_BODY_BYTES + 1) }), []),
    "template_too_large",
  );
  expectRuleError(
    () => validateTemplateFields(baseFields({ body: "bad\u0000body" }), []),
    "template_invalid",
  );
  expectRuleError(
    () => validateTemplateFields(baseFields({ title_pattern: "{{unknown}}" }), []),
    "template_pattern_invalid",
  );
  expectRuleError(
    () => validateTemplateFields(baseFields({ title_pattern: ".hidden" }), []),
    "template_pattern_invalid",
  );
  assert.equal(validateTitlePatternForSave("{{date}} {{title}}"), undefined);
});

test("all eleven presets accepted and photo handles rejected before lookup", () => {
  assert.equal(COVER_PRESET_IDS.length, 11);
  for (const preset of COVER_PRESET_IDS) {
    assert.equal(validateTemplateFields(baseFields({ cover: preset }), []).cover, preset);
    assert.equal(isPresetCover(preset), true);
  }
  const handle = `cover:${"a".repeat(32)}`;
  expectRuleError(
    () => validateTemplateFields(baseFields({ cover: handle }), []),
    "template_photo_unsupported",
  );
  expectRuleError(
    () => validateTemplateFields(baseFields({ cover: "https://example.invalid/a.png" }), []),
    "template_invalid",
  );
});

test("global property defaults keep false/0, enforce strict options and 30-key cap", () => {
  const defs = [
    def("status", "select", [{ value: "Open", color: "blue" }]),
    def("done", "checkbox"),
    def("score", "number"),
    def("labels", "multi_select", [
      { value: "a", color: "gray" },
      { value: "b", color: "green" },
    ]),
  ];
  const clean = validateTemplateProperties(
    { status: "Open", done: false, score: 0, labels: ["a"] },
    defs,
  );
  assert.deepEqual(clean, { done: false, labels: ["a"], score: 0, status: "Open" });
  expectRuleError(
    () => validateTemplateProperties({ status: "Closed" }, defs),
    "template_property_invalid",
  );
  expectRuleError(
    () => validateTemplateProperties({ missing: "x" }, defs),
    "template_property_invalid",
  );
  expectRuleError(
    () => validateTemplateProperties({ status: null }, defs),
    "template_property_invalid",
  );
  expectRuleError(
    () => validateTemplateProperties({ done: 1 }, defs),
    "template_property_invalid",
  );
  const many = {};
  const manyDefs = [];
  for (let i = 0; i < 31; i += 1) {
    const id = `p${i}`;
    manyDefs.push(def(id, "text"));
    many[id] = `value ${i}`;
  }
  const thirty = {};
  for (let i = 0; i < 30; i += 1) thirty[`p${i}`] = `value ${i}`;
  assert.equal(Object.keys(validateTemplateProperties(thirty, manyDefs)).length, 30);
  expectRuleError(() => validateTemplateProperties(many, manyDefs), "template_property_invalid");
});

test("collection ids canonicalize, deduplicate rejects and stay capped at 20", () => {
  assert.deepEqual(validateTemplateFields(baseFields({ collection_ids: [UUID_B, UUID_A] }), []).collection_ids, [
    UUID_A,
    UUID_B,
  ]);
  expectRuleError(
    () => validateTemplateFields(baseFields({ collection_ids: [UUID_A, UUID_A] }), []),
    "template_invalid",
  );
  const ids = Array.from({ length: 21 }, (_, index) => {
    const hex = String(index + 1).padStart(12, "0");
    return `00000000-0000-4000-8000-${hex}`;
  });
  assert.equal(
    validateTemplateFields(baseFields({ collection_ids: ids.slice(0, 20) }), []).collection_ids.length,
    20,
  );
  expectRuleError(
    () => validateTemplateFields(baseFields({ collection_ids: ids }), []),
    "template_invalid",
  );
});

test("save-as mapping escapes title, preserves bytes, maps preset-only cover and collections", () => {
  const note = {
    id: UUID_A,
    title: "{{Quarterly}} plan }}",
    body: "\ufeff# Cafe\u0301\r\n",
    icon: "i:spark",
    cover: "solid-moss",
  };
  const draft = noteToTemplateDraft(note, {
    properties: { done: false, score: 0 },
    collections: [{ id: UUID_B }, { id: UUID_A }, { id: UUID_B }],
  });
  assert.equal(draft.fields.title_pattern, escapeTitleLiteral(note.title));
  assert.equal(renderTitlePreview(draft.fields.title_pattern, { title: "", date: "2026-12-30", time: "15:05" }), note.title);
  assert.equal(draft.fields.body, note.body);
  assert.equal(draft.fields.icon, "i:spark");
  assert.equal(draft.fields.cover, "solid-moss");
  assert.deepEqual(draft.fields.properties, { done: false, score: 0 });
  assert.deepEqual(draft.fields.collection_ids, [UUID_A, UUID_B]);
  assert.equal(draft.coverOmitted, false);
  const photo = noteToTemplateDraft(
    { ...note, cover: `cover:${"b".repeat(32)}` },
    { properties: {}, collections: [] },
  );
  assert.equal(photo.fields.cover, "");
  assert.equal(photo.coverOmitted, true);
  const oversized = Array.from({ length: 21 }, (_, index) =>
    `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  ).map((id) => ({ id }));
  assert.equal(noteToTemplateDraft(note, { properties: {}, collections: oversized }).fields.collection_ids.length, 21);
});

test("page.saveAsTemplate action mirrors duplicate gates and labels exist in both locales", () => {
  const action = PAGE_ACTIONS.find((item) => item.id === "page.saveAsTemplate");
  assert.ok(action);
  assert.deepEqual(action.surfaces, ["header", "tree", "palette"]);
  assert.ok(en.noteTemplates.saveAsTemplate.trim());
  assert.ok(ko.noteTemplates.saveAsTemplate.trim());
  const baseContext = {
    targetKind: "saved",
    isCurrent: true,
    localWorkspace: true,
    workspaceRole: "editor",
    hasVisibleSummary: true,
    pinned: false,
    dirty: false,
    conflict: false,
    saving: false,
    permissionsState: "ready",
    canRead: true,
    canWrite: true,
    canAdmin: false,
  };
  for (const surface of ["header", "tree", "palette"]) {
    const resolved = resolvePageActions(baseContext, surface).find(
      (item) => item.id === "page.saveAsTemplate",
    );
    assert.ok(resolved, surface);
    assert.equal(resolved.labelKey, "noteTemplates.saveAsTemplate");
    assert.equal(resolved.enabled, true);
  }
  const dirty = resolvePageActions({ ...baseContext, dirty: true }, "header").find(
    (item) => item.id === "page.saveAsTemplate",
  );
  assert.equal(dirty.enabled, false);
  assert.equal(dirty.reasonKey, "pageActions.saveFirst");
  const viewer = resolvePageActions({ ...baseContext, workspaceRole: "viewer" }, "header").find(
    (item) => item.id === "page.saveAsTemplate",
  );
  assert.equal(viewer, undefined);
});

test("application command builders freeze snapshots and reuse injected request ids", async () => {
  const fields = baseFields({
    properties: { done: false, labels: ["a"] },
    collection_ids: [UUID_B, UUID_A],
  });
  const create = buildCreateTemplateCommand(fields, "request-1");
  assert.equal(Object.isFrozen(create), true);
  assert.equal(create.request_id, "request-1");
  assert.equal(fields.properties.labels[0], "a");
  const update = buildUpdateTemplateCommand(UUID_A, 3, fields, "request-2", true);
  assert.equal(update.expected_rev, 3);
  assert.equal(update.remove_unavailable, true);
  const plainUpdate = buildUpdateTemplateCommand(UUID_A, 3, fields, "request-2", false);
  assert.equal("remove_unavailable" in plainUpdate, false);
  assert.equal(buildDeleteTemplateCommand(4, "request-3").request_id, "request-3");
  assert.equal(buildDuplicateTemplateCommand(2, "request-4", "Copy").name, "Copy");
  const apply = buildApplyTemplateCommand(5, "request-5", {
    parentId: null,
    title: "Team",
    timezone: "Asia/Seoul",
  });
  assert.deepEqual(apply, {
    expected_rev: 5,
    request_id: "request-5",
    parent_id: null,
    title: "Team",
    timezone: "Asia/Seoul",
  });
  const calls = [];
  const port = {
    async create(body) {
      calls.push(["create", body]);
      return { id: UUID_A, rev: 1 };
    },
    async update(id, body) {
      calls.push(["update", id, body]);
      return { id, rev: body.expected_rev + 1 };
    },
    async remove(id, body) {
      calls.push(["remove", id, body]);
      return { id, deleted: true };
    },
    async duplicate(id, body) {
      calls.push(["duplicate", id, body]);
      return { id: UUID_B, rev: 1 };
    },
    async apply(id, body) {
      calls.push(["apply", id, body]);
      return { note_id: UUID_B, rev: 1 };
    },
  };
  let n = 0;
  const commands = createNoteTemplateCommands(port, {
    newRequestId: () => `injected-${++n}`,
  });
  await commands.create(fields);
  await commands.update(UUID_A, 2, fields, { requestId: "retry-update" });
  await commands.remove(UUID_A, 3);
  await commands.duplicate(UUID_A, 2, "Dup");
  await commands.apply(UUID_A, 4, { title: "Team", timezone: "UTC", requestId: "retry-apply" });
  assert.equal(calls[0][1].request_id, "injected-1");
  assert.equal(calls[1][2].request_id, "retry-update");
  assert.equal(calls[2][2].request_id, "injected-2");
  assert.equal(calls[3][2].request_id, "injected-3");
  assert.equal(calls[4][2].request_id, "retry-apply");
  assert.match(freshTemplateRequestId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("web adapter uses relative /note-templates paths, encoded ids and DELETE JSON", async () => {
  const calls = [];
  const client = createNoteTemplatesClient(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/note-templates") return { templates: [], can_manage: true, can_create_root: true };
    if (path.startsWith("/note-templates/") && !path.includes("duplicate") && !path.includes("apply")) {
      if (options.method === "DELETE") return { id: UUID_A, deleted: true };
      if (options.method === "PUT") return { id: UUID_A, rev: 2 };
      return { template: { id: UUID_A, rev: 1 } };
    }
    if (path.endsWith("/duplicate") || path.endsWith("/apply")) return { id: UUID_B, rev: 1 };
    return { id: UUID_A, rev: 1 };
  });
  await client.list();
  await client.get(UUID_A);
  await client.create({ ...baseFields(), request_id: "r1" });
  await client.update(UUID_A, { ...baseFields(), request_id: "r2", expected_rev: 1 });
  await client.remove(UUID_A, { expected_rev: 2, request_id: "r3" });
  await client.duplicate(UUID_A, { expected_rev: 2, request_id: "r4", name: "Copy" });
  await client.apply(UUID_A, { expected_rev: 2, request_id: "r5", title: "Team", timezone: "UTC" });
  assert.equal(calls[0].path, "/note-templates");
  assert.equal(calls[1].path, `/note-templates/${UUID_A}`);
  assert.equal(calls[2].options.method, "POST");
  assert.equal(calls[3].options.method, "PUT");
  assert.equal(calls[4].options.method, "DELETE");
  assert.deepEqual(calls[4].options.body, { expected_rev: 2, request_id: "r3" });
  assert.equal(calls[5].path, `/note-templates/${UUID_A}/duplicate`);
  assert.equal(calls[6].path, `/note-templates/${UUID_A}/apply`);
  assert.equal((await client.get(UUID_A)).id, UUID_A);
});

test("locale note templates catalog covers all wire error codes and avoids raw token interpolation", () => {
  const codes = [
    "template_invalid",
    "template_pattern_invalid",
    "template_timezone_invalid",
    "template_photo_unsupported",
    "template_property_invalid",
    "template_too_large",
    "template_title_invalid",
    "template_forbidden",
    "template_not_found",
    "template_parent_unavailable",
    "template_collection_unavailable",
    "template_changed",
    "template_dependencies_changed",
    "template_limit",
    "template_request_reused",
    "template_rate_limited",
    "template_unavailable",
  ];
  for (const code of codes) {
    assert.ok(en.noteTemplates.errors[code]?.trim(), `en ${code}`);
    assert.ok(ko.noteTemplates.errors[code]?.trim(), `ko ${code}`);
  }
  for (const key of [
    "manageTemplates",
    "saveAsTemplate",
    "splitLabel",
    "splitPrimary",
    "titlePromptLabel",
    "collectionsUnavailableWarning",
    "propertiesInvalidHint",
    "viewersCannotCreate",
  ]) {
    assert.ok(en.noteTemplates[key]?.trim(), `en ${key}`);
    assert.ok(ko.noteTemplates[key]?.trim(), `ko ${key}`);
  }
  for (const locale of [en, ko]) {
    for (const [key, value] of Object.entries(locale.noteTemplates)) {
      if (typeof value === "string") {
        if (
          key === "updatedAt" ||
          key === "appliedToast" ||
          key === "titlePreviewSample"
        )
          continue;
        assert.equal(
          /\{\{(date|time|title)\}\}/.test(value),
          false,
          `raw template token interpolation in ${key}`,
        );
      }
    }
    assert.equal(/\{\{(date|time)\}\}/.test(locale.noteTemplates.appliedToast), false);
  }
  assert.equal("dailyNoteAction" in en.plugins, false);
  assert.equal("dailyNoteCreatedToast" in ko.plugins, false);
  assert.equal("cmdDailyNote" in en.palette, false);
  assert.equal("cmdDailyNote" in ko.palette, false);
  for (const key of [
    "stepToolListNoteTemplates",
    "stepToolGetNoteTemplate",
    "stepToolCreateNoteTemplate",
    "stepToolUpdateNoteTemplate",
    "stepToolDeleteNoteTemplate",
    "stepToolCreatePageFromTemplate",
    "warningWorkspaceVisibility",
    "warningExcludedPhoto",
    "warningExistingPagesUnchanged",
    "warningPermanentTemplateDelete",
  ]) {
    assert.ok(en.agent[key]?.trim(), `en agent.${key}`);
    assert.ok(ko.agent[key]?.trim(), `ko agent.${key}`);
  }
  for (const kind of [
    "create_note_template",
    "update_note_template",
    "delete_note_template",
    "create_page_from_template",
  ]) {
    assert.ok(en.agent.operations[kind]?.trim(), `en operations.${kind}`);
    assert.ok(ko.agent.operations[kind]?.trim(), `ko operations.${kind}`);
  }
  const pluginSource = readFileSync(resolve(root, "frontend/presentation/plugin-runtime.ts"), "utf8");
  assert.equal(pluginSource.includes("formatDailyTitle"), false);
  assert.ok(pluginSource.includes("renderTemplateString"));
  assert.ok(pluginSource.includes('id: "meeting"'));
  assert.ok(pluginSource.includes('id: "rag-summary"'));
  assert.ok(titleOk(renderTitlePreview("{{date}}", { title: "", date: "2026-12-30", time: "15:05" })));
});
