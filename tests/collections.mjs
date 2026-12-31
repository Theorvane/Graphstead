import test from "node:test";
import assert from "node:assert/strict";
import {
  collectionRequests,
  keyedRequestGuard,
} from "../frontend/application/collection-requests.ts";
import {
  addDays,
  addMonths,
  buildCellPatch,
  calendarMonthCells,
  collisionFreePropertyId,
  daysInMonth,
  formatDate,
  isLeapYear,
  isSafeHttpUrl,
  isValidDateString,
  isValidPropertyId,
  MAX_MULTI_SELECT,
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  ownValue,
  parseDateParts,
  preparePropertyValue,
  propertyIdBase,
  serializeCellValue,
  titleOk,
  titleValidation,
  todayLocalDate,
  validatePropertyName,
  validatePropertyOptionValue,
  weekdayOfDate,
} from "../frontend/domain/property-values.ts";
import {
  FILTER_OPS_BY_TYPE,
  buildQueryPayload,
  builtinFieldRef,
  clampColumnWidth,
  clauseIsComplete,
  cloneView,
  derivePresetViews,
  fieldRefKey,
  freshViewId,
  isValidViewId,
  materializeViews,
  parseFieldRefKey,
  propertyFieldRef,
  sanitizeViewForProperties,
} from "../frontend/domain/collection-views.ts";
import {
  advanceOriginAcrossAck,
  resolveRowAckSnapshot,
  sameAckSnapshot,
  sameLinkedSnapshot,
  walkRowAckChain,
} from "../frontend/domain/item-revisions.ts";
import { DEFAULT_SECTION_ORDER } from "../frontend/domain/navigation.ts";

test("collectionRequests scopes guards by workspace and collection and distinguishes intents", () => {
  const start = collectionRequests();
  const q1 = start("A", "query", "w1");
  const q2 = start("A", "query", "w1");
  assert.equal(q2(), true, "newer query applies");
  assert.equal(q1(), false, "older query is discarded");

  const otherWorkspace = start("A", "query", "w2");
  assert.equal(
    otherWorkspace(),
    true,
    "same collection id in another workspace is a separate scope",
  );
  const staleReload = start("A", "reload", "w1");
  const staleAgain = start("A", "query", "w1");
  assert.equal(staleAgain(), true, "newer same-key request wins");
  assert.equal(staleReload(), false, "older same-key reload cannot override newer request");

  const navB = start("B", "navigation", "w2");
  assert.equal(navB(), true);
  assert.equal(staleAgain(), false, "navigation supersedes pending queries from other collection");
  const reloadA = start("A", "reload", "w1");
  assert.equal(reloadA(), true, "same-key refresh still competes after navigation");
  const navB2 = start("B", "navigation", "w2");
  assert.equal(navB2(), true, "refresh A never cancels a later navigation to B");

  const oldNav = start("C", "navigation", "w1");
  const newNav = start("C", "navigation", "w1");
  assert.equal(newNav(), true);
  assert.equal(oldNav(), false, "newer navigation supersedes older navigation");

  const legacyClick = start("A", false);
  const legacyReload = start("A", true);
  assert.equal(legacyReload(), true);
  assert.equal(legacyClick(), false);
});

test("keyed list guards separate workspace, language and cursor sequences", () => {
  const guard = keyedRequestGuard();
  const first = guard("w:en:0");
  const second = guard("w:ko:0");
  assert.equal(second(), true);
  assert.equal(first(), true, "different language key is independent");
  const third = guard("w:ko:0");
  const fourth = guard("w:ko:0");
  assert.equal(fourth(), true);
  assert.equal(third(), false, "older same-key request is superseded");
});

test("navigation default section order uses collections, not databases", () => {
  assert.deepEqual(
    [...DEFAULT_SECTION_ORDER],
    ["favorites", "recent", "shared", "collections", "pages"],
  );
});

test("item revision edges follow only matching snapshots and never a stale token", () => {
  const from = { rev: 1, noteRev: 2, propertiesRev: 0, contentRev: 1 };
  const to = { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 2 };
  assert.equal(sameLinkedSnapshot({ noteRev: 2, propertiesRev: 0 }, from), true);
  assert.equal(sameLinkedSnapshot({ noteRev: 3, propertiesRev: 0 }, from), false);
  assert.equal(sameAckSnapshot(from, { ...from }), true);
  assert.equal(sameAckSnapshot(from, { ...from, rev: 2 }), false);
  assert.equal(sameAckSnapshot(from, { ...from, contentRev: 2 }), false);

  const chain = new Map([[1, { from, to }]]);
  const resolved = resolveRowAckSnapshot(from, chain);
  assert.deepEqual(resolved, to);
  assert.equal(
    resolveRowAckSnapshot({ ...from, noteRev: 3 }, chain).rev,
    1,
    "different linked snapshot cannot follow the edge",
  );
  assert.equal(
    resolveRowAckSnapshot({ ...from, rev: 9 }, chain).rev,
    9,
    "unrelated revision does not jump the chain",
  );

  // A draft captured after the operation's detail refresh may carry the output
  // content revision with still-rendered input row tokens.
  const contentRefreshed = { ...from, contentRev: 2 };
  assert.deepEqual(resolveRowAckSnapshot(contentRefreshed, chain), to);

  const tokens = new Map([[2, { from, to }]]);
  assert.deepEqual(
    resolveRowAckSnapshot(
      { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 1 },
      new Map(),
      tokens,
    ),
    to,
    "token supplements matching output linked revisions",
  );
  assert.equal(
    resolveRowAckSnapshot(
      { rev: 2, noteRev: 4, propertiesRev: 1, contentRev: 1 },
      new Map(),
      tokens,
    ).noteRev,
    4,
    "token does not apply to an unrelated linked snapshot",
  );
  assert.equal(
    resolveRowAckSnapshot(
      { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 9 },
      new Map(),
      tokens,
    ).contentRev,
    9,
    "token does not apply after a newer render content revision",
  );
  const jumped = { from, to: { ...to, contentRev: 3 } };
  assert.deepEqual(
    resolveRowAckSnapshot(from, new Map([[1, jumped]])),
    { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 1 },
    "jumped content acknowledgment keeps the draft content guard",
  );
  assert.deepEqual(
    resolveRowAckSnapshot(
      { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 1 },
      new Map(),
      new Map([[2, jumped]]),
    ),
    { rev: 2, noteRev: 2, propertiesRev: 1, contentRev: 1 },
    "cached token jump never adopts an unseen peer content revision",
  );
  assert.deepEqual(
    advanceOriginAcrossAck(
      { expectedRev: 1, expectedNoteRev: 2, expectedPropertiesRev: 0, expectedContentRev: 1 },
      jumped,
    ),
    { expectedRev: 2, expectedNoteRev: 2, expectedPropertiesRev: 1, expectedContentRev: 1 },
    "ack listener advances item and linked tokens only",
  );
  assert.deepEqual(
    advanceOriginAcrossAck(
      { expectedRev: 1, expectedNoteRev: 2, expectedPropertiesRev: 0, expectedContentRev: 1 },
      { from, to },
    ),
    { expectedRev: 2, expectedNoteRev: 2, expectedPropertiesRev: 1, expectedContentRev: 2 },
    "contiguous single-step acknowledgment advances the content guard",
  );
  assert.equal(
    advanceOriginAcrossAck(
      { expectedRev: 1, expectedNoteRev: 3, expectedPropertiesRev: 0, expectedContentRev: 2 },
      { from, to },
    ),
    null,
    "mismatched linked snapshot never advances",
  );
  assert.equal(
    walkRowAckChain(new Map([[1, { from, to }]]), 1),
    1,
    "linked edges never walked blindly",
  );
  assert.equal(
    walkRowAckChain(
      new Map([[1, { from: { rev: 1, contentRev: 1 }, to: { rev: 2, contentRev: 2 } }]]),
      1,
    ),
    2,
    "unlinked chain walks to the acknowledged revision",
  );
});

test("date-only calendar math has no UTC drift and handles leap days", () => {
  assert.equal(isLeapYear(2024), true);
  assert.equal(isLeapYear(2100), false);
  assert.equal(isLeapYear(2000), true);
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2023, 2), 28);
  assert.equal(isValidDateString("2024-02-29"), true);
  assert.equal(isValidDateString("2023-02-29"), false);
  assert.deepEqual(parseDateParts("2024-02-29"), { year: 2024, month: 2, day: 29 });
  assert.equal(weekdayOfDate(2024, 9, 1), 0);
  assert.equal(weekdayOfDate(2024, 1, 1), 1);
  const feb2024 = calendarMonthCells(2024, 2, 0);
  assert.equal(feb2024.length % 7, 0);
  assert.equal(feb2024[4], "2024-02-01");
  assert.ok(feb2024.includes("2024-02-29"));
  assert.deepEqual(addDays(2023, 12, 31, 1), { year: 2024, month: 1, day: 1 });
  assert.deepEqual(addMonths(2024, 12, 1), { year: 2025, month: 1 });
  assert.equal(formatDate(2024, 2, 29), "2024-02-29");
  assert.equal(todayLocalDate(new Date(2024, 1, 29, 23, 59, 59)), "2024-02-29");
});

test("title_ok client mirror matches canonical rules", () => {
  assert.equal(titleOk("  Cafe\u0301 planning  "), true);
  assert.deepEqual(titleValidation("  Cafe\u0301  ").title, "Caf\u00e9");
  assert.equal(titleOk("a".repeat(180)), true);
  assert.equal(titleOk("a".repeat(181)), false);
  assert.equal(titleOk("😀".repeat(180)), true);
  for (const bad of [
    "",
    "   ",
    ".hidden",
    "a/b",
    "a\\b",
    "[[page]]",
    "page]]",
    "a\u0000b",
    "a\u0001b",
  ]) {
    assert.equal(titleOk(bad), false, `expected rejected: ${JSON.stringify(bad)}`);
  }
});

test("legacy view ids materialize to fresh valid ids and presets derive per locale", () => {
  const props = [
    { id: "status", name: "Status", type: "select", options: [] },
    { id: "title", name: "Title prop", type: "text" },
  ];
  const legacy = ["table", "board", "gallery", "list"].map((kind) => ({
    id: `legacy-${kind}`,
    name: kind,
    kind,
    visible_properties: props.map((p) => p.id),
    widths: {},
    filters: [],
    filter_match: "and",
    sorts: [],
    group_by: null,
    date_property_id: null,
  }));
  const result = materializeViews(legacy, "legacy-board");
  assert.equal(result.views.length, 4);
  for (const id of result.views.map((v) => v.id)) {
    assert.equal(isValidViewId(id), true);
    assert.equal(id.startsWith("legacy-"), false);
  }
  assert.equal(result.defaultViewId, result.views[1].id);
  assert.equal(result.idMap["legacy-board"], result.views[1].id);

  const ko = derivePresetViews(props, "ko");
  const en = derivePresetViews(props, "en");
  assert.deepEqual(
    ko.map((v) => v.id),
    ["view-table", "view-board", "view-gallery", "view-list"],
  );
  assert.deepEqual(
    ko.map((v) => v.name),
    ["표", "보드", "갤러리", "목록"],
  );
  assert.deepEqual(
    en.map((v) => v.name),
    ["Table", "Board", "Gallery", "List"],
  );
  assert.equal(isValidViewId(freshViewId("calendar", new Set())), true);
});

test("view sanitization strips removed fields and clamps widths", () => {
  const props = [
    { id: "status", name: "Status", type: "select", options: [] },
    { id: "due", name: "Due", type: "date" },
  ];
  const view = {
    id: "view-table",
    name: "Table",
    kind: "table",
    visible_properties: ["status", "removed"],
    widths: { title: 900, status: 20, removed: 100 },
    filters: [
      { field: propertyFieldRef("removed"), op: "equals", value: "x" },
      { field: builtinFieldRef("title"), op: "contains", value: "a" },
    ],
    filter_match: "and",
    sorts: [{ field: propertyFieldRef("removed"), direction: "asc" }],
    group_by: "removed",
    date_property_id: "removed",
  };
  const clean = sanitizeViewForProperties(view, props);
  assert.deepEqual(clean.visible_properties, ["status"]);
  assert.deepEqual(clean.widths, { title: 640, status: 96 });
  assert.equal(clean.filters.length, 1);
  assert.equal(clean.sorts.length, 0);
  assert.equal(clean.group_by, null);
  assert.equal(clean.date_property_id, null);
  assert.deepEqual(cloneView(view), view);
});

test("strict cell serialization clears with null/[] and rejects invalid typed values", () => {
  const text = { id: "note", name: "Note", type: "text" };
  const number = { id: "pts", name: "Points", type: "number" };
  const checkbox = { id: "done", name: "Done", type: "checkbox" };
  const date = { id: "due", name: "Due", type: "date" };
  const url = { id: "link", name: "Link", type: "url" };
  const select = {
    id: "status",
    name: "Status",
    type: "select",
    options: [
      { value: "Todo", color: "gray" },
      { value: "Done", color: "green" },
    ],
  };
  const multi = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { value: "RAG", color: "blue" },
      { value: "Wiki", color: "purple" },
    ],
  };
  assert.deepEqual(serializeCellValue(text, "  hello  "), { ok: true, value: "hello" });
  assert.deepEqual(serializeCellValue(text, ""), { ok: true, value: null });
  assert.deepEqual(buildCellPatch(text, "   "), { ok: true, patch: { note: null } });
  assert.equal(serializeCellValue(text, "x".repeat(301)).ok, false);
  assert.deepEqual(serializeCellValue(number, "12.5"), { ok: true, value: 12.5 });
  assert.deepEqual(serializeCellValue(number, 0), { ok: true, value: 0 });
  assert.equal(serializeCellValue(number, true).ok, false);
  assert.deepEqual(serializeCellValue(checkbox, false), { ok: true, value: false });
  assert.equal(serializeCellValue(checkbox, "true").ok, false);
  assert.deepEqual(serializeCellValue(date, "2024-02-29"), { ok: true, value: "2024-02-29" });
  assert.equal(serializeCellValue(date, "2023-02-29").ok, false);
  assert.deepEqual(serializeCellValue(url, "https://example.invalid/a?b=1"), {
    ok: true,
    value: "https://example.invalid/a?b=1",
  });
  for (const bad of [
    "ftp://example.invalid",
    "javascript:alert(1)",
    "https://u:p@example.invalid",
    "https://example.invalid/a b",
  ]) {
    assert.equal(serializeCellValue(url, bad).ok, false, bad);
  }
  assert.deepEqual(serializeCellValue(select, " Todo "), { ok: true, value: "Todo" });
  assert.deepEqual(serializeCellValue(select, ""), { ok: true, value: null });
  assert.equal(serializeCellValue(select, "Unknown").ok, false);
  assert.deepEqual(serializeCellValue(multi, "RAG, Wiki, RAG"), {
    ok: true,
    value: ["RAG", "Wiki"],
  });
  assert.deepEqual(buildCellPatch(multi, " "), { ok: true, patch: { tags: [] } });
});

test("multi_select preserves configured comma values and caps at 20 entries", () => {
  assert.equal(MAX_MULTI_SELECT, 20);
  const configured = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { value: "In progress, review", color: "blue" },
      { value: "RAG", color: "purple" },
    ],
  };
  assert.deepEqual(serializeCellValue(configured, ["In progress, review", "RAG"]), {
    ok: true,
    value: ["In progress, review", "RAG"],
  });
  assert.equal(serializeCellValue(configured, ["In progress"]).ok, false);
  const free = { id: "labels", name: "Labels", type: "multi_select", options: [] };
  const twenty = Array.from({ length: MAX_MULTI_SELECT }, (_, i) => `t${i}`);
  assert.deepEqual(serializeCellValue(free, twenty), { ok: true, value: twenty });
  assert.equal(serializeCellValue(free, [...twenty, "t20"]).ok, false);
  assert.equal(serializeCellValue(free, ["a\u0000b"]).ok, false);
});

test("own-key access, free-form select and legacy option preservation are prototype-safe", () => {
  assert.equal(ownValue({}, "constructor"), undefined);
  assert.equal(ownValue({ constructor: true }, "constructor"), true);
  const checkbox = { id: "constructor", name: "Constructor", type: "checkbox" };
  assert.equal(serializeCellValue(checkbox, false).ok, true);
  const select = {
    id: "status",
    name: "Status",
    type: "select",
    options: [{ value: "Todo", color: "gray" }],
  };
  assert.equal(serializeCellValue(select, "Legacy", "Legacy").ok, true);
  assert.equal(serializeCellValue(select, "Legacy").ok, false);
  const freeSelect = { id: "stage", name: "Stage", type: "select", options: [] };
  assert.deepEqual(serializeCellValue(freeSelect, " Discovery "), { ok: true, value: "Discovery" });
  const multi = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { value: "RAG", color: "blue" },
      { value: "Wiki", color: "purple" },
    ],
  };
  assert.deepEqual(serializeCellValue(multi, ["OldTag", "RAG"], ["OldTag"]), {
    ok: true,
    value: ["OldTag", "RAG"],
  });
  assert.equal(serializeCellValue(multi, ["OldTag", "RAG"]).ok, false);
  const def = {
    id: "status",
    name: "Status",
    type: "select",
    options: [...select.options, { value: "Done", color: "green" }],
    rev: 1,
  };
  assert.deepEqual(preparePropertyValue(def, " Done ", "Todo", true), {
    ok: true,
    value: "Done",
    unchanged: false,
  });
  assert.equal(
    preparePropertyValue({ ...def, type: "number", options: [] }, "abc", null, false).ok,
    false,
  );
  assert.equal(
    preparePropertyValue({ ...def, type: "checkbox", options: [] }, true, false, true).ok,
    true,
  );
});

test("query payload emits structured field refs, bounded clauses and S/B tokens", () => {
  const clauses = Array.from({ length: 14 }, (_, i) => ({
    field: i % 2 === 0 ? propertyFieldRef("status") : builtinFieldRef("title"),
    op: i % 2 === 0 ? "equals" : "contains",
    value: i % 2 === 0 ? "Todo" : "road",
  }));
  const sorts = Array.from({ length: 5 }, (_, i) => ({
    field: propertyFieldRef("due"),
    direction: i % 2 === 0 ? "asc" : "desc",
  }));
  const payload = buildQueryPayload({
    q: "  roadmap  ",
    filters: clauses,
    filterMatch: "or",
    sorts,
    groupBy: null,
    groupKey: false,
    datePropertyId: null,
    page: 3,
    limit: 25,
    lang: "en",
    expectedCollectionRev: 4,
    expectedContentRev: 7,
  });
  assert.equal(payload.q, "roadmap");
  assert.equal(payload.page, 3);
  assert.equal(payload.limit, 25);
  assert.equal(payload.filter_match, "or");
  assert.equal(Array.isArray(payload.filters) ? 0 : payload.filters.clauses.length, 12);
  assert.deepEqual(Array.isArray(payload.filters) ? null : payload.filters.clauses[0].field, {
    kind: "property",
    id: "status",
  });
  assert.equal(payload.sorts?.length, 3);
  assert.equal(payload.group_by, null);
  assert.equal(payload.group_key, false);
  assert.equal(payload.date_property_id, null);
  assert.equal(payload.expected_collection_rev, 4);
  assert.equal(payload.expected_content_rev, 7);

  const minimal = buildQueryPayload({});
  assert.equal("q" in minimal, false);
  assert.equal("filters" in minimal, false);
  assert.equal(minimal.page, 1);
  assert.equal(minimal.limit, 50);
  assert.equal(FILTER_OPS_BY_TYPE.select.includes("contains"), false);

  for (const ref of [propertyFieldRef("status"), builtinFieldRef("title")]) {
    assert.equal(fieldRefKey(ref).startsWith(ref.kind + ":"), true);
    assert.deepEqual(parseFieldRefKey(fieldRefKey(ref)), ref);
  }
  assert.equal(parseFieldRefKey("bogus"), null);
});

test("buildQueryPayload distinguishes explicit empty filters/sorts from inheritance", () => {
  const clearFilter = buildQueryPayload({ viewId: "view-table", filters: [] });
  assert.equal("filters" in clearFilter, true);
  assert.deepEqual(clearFilter.filters, []);
  assert.equal("sorts" in clearFilter, false);

  const clearSort = buildQueryPayload({ viewId: "view-table", sorts: [] });
  assert.equal("sorts" in clearSort, true);
  assert.deepEqual(clearSort.sorts, []);
  assert.equal("filters" in clearSort, false);

  const clearBoth = buildQueryPayload({
    viewId: "view-table",
    filters: [],
    sorts: [],
  });
  assert.deepEqual(clearBoth.filters, []);
  assert.deepEqual(clearBoth.sorts, []);

  const inherit = buildQueryPayload({ viewId: "view-table" });
  assert.equal("filters" in inherit, false);
  assert.equal("sorts" in inherit, false);
});

test("filter completeness matches field type and operator", () => {
  const props = new Map([
    ["status", { id: "status", name: "Status", type: "select", options: [] }],
    ["due", { id: "due", name: "Due", type: "date" }],
    ["points", { id: "points", name: "Points", type: "number" }],
    ["done", { id: "done", name: "Done", type: "checkbox" }],
  ]);
  assert.equal(
    clauseIsComplete({ field: builtinFieldRef("title"), op: "contains", value: "a" }, props),
    true,
  );
  assert.equal(
    clauseIsComplete({ field: builtinFieldRef("title"), op: "contains", value: "" }, props),
    false,
  );
  assert.equal(
    clauseIsComplete({ field: propertyFieldRef("status"), op: "is_empty", value: null }, props),
    true,
  );
  assert.equal(
    clauseIsComplete(
      { field: propertyFieldRef("due"), op: "between", value: ["2024-01-01", "2024-02-01"] },
      props,
    ),
    true,
  );
  assert.equal(
    clauseIsComplete(
      { field: propertyFieldRef("due"), op: "between", value: ["2024-02-01", "2024-01-01"] },
      props,
    ),
    false,
  );
  assert.equal(
    clauseIsComplete({ field: propertyFieldRef("done"), op: "equals", value: false }, props),
    true,
  );
  assert.equal(
    clauseIsComplete({ field: propertyFieldRef("points"), op: "gt", value: 3 }, props),
    true,
  );
  assert.equal(
    clauseIsComplete({ field: propertyFieldRef("status"), op: "in", value: ["A", "B"] }, props),
    true,
  );
});

test("column width clamping respects backend bounds", () => {
  assert.equal(clampColumnWidth("title", 100), 180);
  assert.equal(clampColumnWidth("title", 900), 640);
  assert.equal(clampColumnWidth("status", 20), 96);
  assert.equal(clampColumnWidth("status", 220.4), 220);
});

test("property catalog helpers are collision-aware and safe for legal IDs", () => {
  assert.equal(propertyIdBase("Owner Name"), "owner_name");
  const korean = propertyIdBase("프로젝트 상태");
  assert.match(korean, /^prop_[a-z0-9]+$/);
  assert.equal(propertyIdBase("프로젝트 상태"), korean);
  for (const id of [propertyIdBase("!!!"), korean, "constructor"]) {
    assert.equal(isValidPropertyId(id), true, id);
  }
  assert.equal(isValidPropertyId("Upper"), false);
  assert.deepEqual(collisionFreePropertyId("Owner", []), {
    id: "owner",
    base: "owner",
    collided: false,
  });
  assert.equal(collisionFreePropertyId("Owner", ["owner"]).id, "owner_2");
  assert.equal(collisionFreePropertyId("Owner", ["owner", "owner_2"]).id, "owner_3");
  const suffixed = collisionFreePropertyId("a".repeat(48), ["a".repeat(48)]);
  assert.equal(suffixed.collided, true);
  assert.ok(suffixed.id.length <= 48);
  assert.equal(MAX_SELECT_OPTIONS, 40);
  assert.equal(MAX_PROPERTY_NAME, 60);
  assert.equal(MAX_OPTION_VALUE, 60);
  assert.equal(validatePropertyName(" Owner "), true);
  assert.equal(validatePropertyName("a".repeat(61)), false);
  assert.equal(validatePropertyOptionValue("Done"), true);
  assert.equal(validatePropertyOptionValue("line\nbreak"), false);
  assert.equal(isSafeHttpUrl("https://example.invalid/a?b=1"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
});
