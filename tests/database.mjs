import test from "node:test";
import assert from "node:assert/strict";
import { databaseRequests } from "../frontend/presentation/database-requests.ts";
import {
  addDays,
  addMonths,
  FILTER_OPS_BY_TYPE,
  buildCellPatch,
  buildQueryPayload,
  builtinFieldRef,
  calendarMonthCells,
  clampColumnWidth,
  collisionFreePropertyId,
  daysInMonth,
  fieldRefKey,
  formatDate,
  isLeapYear,
  isSafeHttpUrl,
  isValidDateString,
  isValidPropertyId,
  isValidViewId,
  MAX_MULTI_SELECT,
  MAX_OPTION_VALUE,
  MAX_PROPERTY_NAME,
  MAX_SELECT_OPTIONS,
  materializeViews,
  ownValue,
  parseDateParts,
  parseFieldRefKey,
  propertyFieldRef,
  propertyIdBase,
  serializeCellValue,
  titleOk,
  titleValidation,
  todayLocalDate,
  validatePropertyName,
  validatePropertyOptionValue,
  weekdayOfDate,
} from "../frontend/presentation/database-model.ts";

test("databaseRequests scopes guards by workspace and database and distinguishes intents", () => {
  const start = databaseRequests();
  const q1 = start("A", "query", "w1");
  const q2 = start("A", "query", "w1");
  assert.equal(q2(), true, "newer query applies");
  assert.equal(q1(), false, "older query is discarded");

  const otherWorkspace = start("A", "query", "w2");
  assert.equal(otherWorkspace(), true, "same db id in another workspace is a separate scope");
  const staleReload = start("A", "reload", "w1");
  const staleAgain = start("A", "query", "w1");
  assert.equal(staleAgain(), true, "newer same-key request wins");
  assert.equal(staleReload(), false, "older same-key reload cannot override newer request");

  const navB = start("B", "navigation", "w2");
  assert.equal(navB(), true);
  assert.equal(staleAgain(), false, "navigation supersedes pending queries from other db");
  const reloadA = start("A", "reload", "w1");
  assert.equal(reloadA(), true, "same-key refresh still competes after navigation");
  const navB2 = start("B", "navigation", "w2");
  assert.equal(navB2(), true, "refresh A never cancels a later navigation to B");

  const oldNav = start("C", "navigation", "w1");
  const newNav = start("C", "navigation", "w1");
  assert.equal(newNav(), true);
  assert.equal(oldNav(), false, "newer navigation supersedes older navigation");
});

test("legacy navigation/reload call forms remain compatible", () => {
  const start = databaseRequests();
  const click = start("A", false);
  const reload = start("A", true);
  assert.equal(reload(), true);
  assert.equal(click(), false);
  const older = start("A", true);
  const newer = start("A", true);
  assert.equal(newer(), true);
  assert.equal(older(), false);
});

test("date-only calendar math has no UTC drift and handles leap days", () => {
  assert.equal(isLeapYear(2024), true);
  assert.equal(isLeapYear(2028), true);
  assert.equal(isLeapYear(2100), false);
  assert.equal(isLeapYear(2000), true);
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(daysInMonth(2023, 2), 28);
  assert.equal(daysInMonth(2024, 4), 30);
  assert.equal(isValidDateString("2024-02-29"), true);
  assert.equal(isValidDateString("2023-02-29"), false);
  assert.equal(isValidDateString("2024-13-01"), false);
  assert.equal(isValidDateString("2024-2-9"), false);
  assert.deepEqual(parseDateParts("2024-02-29"), { year: 2024, month: 2, day: 29 });

  // Sunday/Monday offsets, independent of the host timezone.
  assert.equal(weekdayOfDate(2024, 9, 1), 0, "2024-09-01 is Sunday");
  assert.equal(weekdayOfDate(2024, 1, 1), 1, "2024-01-01 is Monday");
  assert.equal(weekdayOfDate(2024, 2, 29), 4, "2024-02-29 is Thursday");
  assert.equal(weekdayOfDate(2028, 2, 29), 2, "2028-02-29 is Tuesday");

  const feb2024 = calendarMonthCells(2024, 2, 0);
  assert.equal(feb2024.length % 7, 0);
  assert.equal(feb2024[0], null);
  assert.equal(feb2024[1], null);
  assert.equal(feb2024[2], null);
  assert.equal(feb2024[3], null);
  assert.equal(feb2024[4], "2024-02-01");
  assert.ok(feb2024.includes("2024-02-29"));
  assert.equal(feb2024.filter(Boolean).length, 29);
  const feb2028 = calendarMonthCells(2028, 2, 0);
  assert.ok(feb2028.includes("2028-02-29"));
  assert.equal(feb2028.filter(Boolean).length, 29);
  const sep2024 = calendarMonthCells(2024, 9, 0);
  assert.equal(sep2024[0], "2024-09-01");
  const sepMon = calendarMonthCells(2024, 9, 1);
  assert.equal(sepMon[0], null);
  assert.equal(sepMon[6], "2024-09-01");

  assert.deepEqual(addDays(2023, 12, 31, 1), { year: 2024, month: 1, day: 1 });
  assert.deepEqual(addDays(2024, 2, 28, 1), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(addDays(2024, 3, 1, -1), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(addMonths(2024, 12, 1), { year: 2025, month: 1 });
  assert.deepEqual(addMonths(2024, 1, -1), { year: 2023, month: 12 });
  assert.equal(formatDate(2024, 2, 29), "2024-02-29");
  assert.equal(todayLocalDate(new Date(2024, 1, 29, 23, 59, 59)), "2024-02-29");
});

test("title_ok client mirror matches Python parity rules", () => {
  assert.equal(titleOk("  Cafe\u0301 planning  "), true);
  assert.deepEqual(titleValidation("  Cafe\u0301  ").title, "Caf\u00e9");
  assert.equal(titleOk("a".repeat(180)), true);
  for (let length = 181; length <= 200; length++) {
    assert.equal(titleOk("a".repeat(length)), false, `expected ${length}-character title rejected`);
    assert.equal(titleValidation("a".repeat(length)).reason, "length");
  }
  assert.equal(titleOk("  " + "a".repeat(180) + "  "), true, "trimmed boundary is 180");
  assert.equal(titleOk("😀".repeat(180)), true, "code point length, not UTF-16 units");
  assert.equal(titleOk("😀".repeat(181)), false);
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
    "a\u001fb",
  ]) {
    assert.equal(titleOk(bad), false, `expected rejected: ${JSON.stringify(bad)}`);
  }
});

test("legacy virtual views materialize to fresh non-legacy view ids", () => {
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
    sorts: [],
    group_by: null,
    date_property_id: null,
  }));
  const result = materializeViews(legacy, "legacy-board");
  assert.equal(result.views.length, 4);
  const ids = result.views.map((v) => v.id);
  assert.equal(new Set(ids).size, 4);
  for (const id of ids) {
    assert.equal(isValidViewId(id), true, id);
    assert.equal(id.startsWith("legacy-"), false, id);
    assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  }
  assert.equal(result.defaultViewId, result.views[1].id);
  assert.equal(result.idMap["legacy-board"], result.views[1].id);

  const mixed = materializeViews(
    [{ ...legacy[0], id: "v-custom-keep", filter_match: "or" }, { ...legacy[1] }],
    "v-custom-keep",
  );
  assert.equal(mixed.views[0].id, "v-custom-keep");
  assert.equal(mixed.views[0].filter_match, "or");
  assert.equal(mixed.defaultViewId, "v-custom-keep");
  assert.notEqual(mixed.views[1].id, "legacy-board");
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
  assert.deepEqual(serializeCellValue(number, ""), { ok: true, value: null });
  assert.equal(serializeCellValue(number, "abc").ok, false);
  assert.equal(serializeCellValue(number, Number.POSITIVE_INFINITY).ok, false);
  assert.equal(serializeCellValue(number, true).ok, false);

  assert.deepEqual(serializeCellValue(checkbox, false), { ok: true, value: false });
  assert.equal(serializeCellValue(checkbox, "true").ok, false);

  assert.deepEqual(serializeCellValue(date, "2024-02-29"), { ok: true, value: "2024-02-29" });
  assert.deepEqual(serializeCellValue(date, ""), { ok: true, value: null });
  assert.equal(serializeCellValue(date, "2023-02-29").ok, false);
  assert.equal(serializeCellValue(date, "02/29/2024").ok, false);

  assert.deepEqual(serializeCellValue(url, "https://example.invalid/a?b=1"), {
    ok: true,
    value: "https://example.invalid/a?b=1",
  });
  assert.deepEqual(serializeCellValue(url, ""), { ok: true, value: null });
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
  assert.deepEqual(serializeCellValue(multi, ""), { ok: true, value: [] });
  assert.deepEqual(serializeCellValue(multi, []), { ok: true, value: [] });
  assert.deepEqual(buildCellPatch(multi, " "), { ok: true, patch: { tags: [] } });
  assert.equal(serializeCellValue(multi, ["RAG", "Bogus"]).ok, false);
});

test("multi_select preserves configured comma values losslessly and caps at 20 items", () => {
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
  assert.deepEqual(serializeCellValue(configured, ["In progress, review"]), {
    ok: true,
    value: ["In progress, review"],
  });
  assert.equal(serializeCellValue(configured, ["In progress"]).ok, false);
  assert.equal(serializeCellValue(configured, ["review"]).ok, false);

  const free = { id: "labels", name: "Labels", type: "multi_select", options: [] };
  const twenty = Array.from({ length: MAX_MULTI_SELECT }, (_, i) => `t${i}`);
  assert.deepEqual(serializeCellValue(free, twenty), { ok: true, value: twenty });
  assert.deepEqual(serializeCellValue(free, twenty.join(",")), { ok: true, value: twenty });
  assert.equal(serializeCellValue(free, [...twenty, "t20"]).ok, false);
  assert.equal(serializeCellValue(free, `${twenty.join(",")},t20`).ok, false);
  assert.equal(serializeCellValue(free, ["a\u0000b"]).ok, false);
  assert.equal(serializeCellValue(free, ["x".repeat(61)]).ok, false);
  assert.equal(serializeCellValue(free, ["line\nbreak"]).ok, false);
});

test("own-key access and legacy option preservation are prototype-safe", () => {
  assert.equal(ownValue({}, "constructor"), undefined);
  assert.equal(ownValue({ constructor: true }, "constructor"), true);
  assert.equal(ownValue(undefined, "constructor"), undefined);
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
  const multi = {
    id: "tags",
    name: "Tags",
    type: "multi_select",
    options: [
      { value: "RAG", color: "blue" },
      { value: "Wiki", color: "purple" },
    ],
  };
  assert.deepEqual(serializeCellValue(multi, ["OldTag", "RAG"], ["OldTag", "Wiki"]), {
    ok: true,
    value: ["OldTag", "RAG"],
  });
  assert.equal(serializeCellValue(multi, ["OldTag", "RAG"]).ok, false);
  assert.deepEqual(buildCellPatch(multi, ["OldTag", "Wiki"], ["OldTag"]), {
    ok: true,
    patch: { tags: ["OldTag", "Wiki"] },
  });
});

test("query payload builder emits structured field refs and bounded clauses", () => {
  const fields = [
    { kind: "property", id: "status" },
    { kind: "builtin", name: "title" },
  ];
  assert.deepEqual(propertyFieldRef("status"), fields[0]);
  assert.deepEqual(builtinFieldRef("title"), fields[1]);
  for (const ref of fields) {
    assert.equal(fieldRefKey(ref).startsWith(ref.kind + ":"), true);
    assert.deepEqual(parseFieldRefKey(fieldRefKey(ref)), ref);
  }
  assert.equal(parseFieldRefKey("bogus"), null);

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
  });
  assert.equal(payload.q, "roadmap");
  assert.equal(payload.page, 3);
  assert.equal(payload.limit, 25);
  assert.equal(payload.lang, "en");
  assert.equal(payload.filter_match, "or");
  assert.equal(Array.isArray(payload.filters) ? null : payload.filters.match, "or");
  assert.equal(Array.isArray(payload.filters) ? 0 : payload.filters.clauses.length, 12);
  assert.deepEqual(Array.isArray(payload.filters) ? null : payload.filters.clauses[0].field, {
    kind: "property",
    id: "status",
  });
  assert.deepEqual(Array.isArray(payload.filters) ? null : payload.filters.clauses[1].field, {
    kind: "builtin",
    name: "title",
  });
  assert.equal(payload.sorts.length, 3);
  assert.equal("group_by" in payload && payload.group_by, null);
  assert.equal(payload.group_key, false);
  assert.equal("date_property_id" in payload && payload.date_property_id, null);

  const minimal = buildQueryPayload({});
  assert.equal("q" in minimal, false);
  assert.equal("filters" in minimal, false);
  assert.equal("sorts" in minimal, false);
  assert.equal("group_by" in minimal, false);
  assert.equal("group_key" in minimal, false);
  assert.equal(minimal.page, 1);
  assert.equal(minimal.limit, 50);
  assert.equal(FILTER_OPS_BY_TYPE.select.includes("contains"), false);
});

test("column width clamping respects backend bounds", () => {
  assert.equal(clampColumnWidth("title", 100), 180);
  assert.equal(clampColumnWidth("title", 900), 640);
  assert.equal(clampColumnWidth("status", 20), 96);
  assert.equal(clampColumnWidth("status", 2000), 640);
  assert.equal(clampColumnWidth("status", 220.4), 220);
});

test("shared property catalog helpers are collision-aware, deterministic and safe for legal IDs", () => {
  assert.equal(propertyIdBase("Owner Name"), "owner_name");
  assert.equal(propertyIdBase("  Project / Status!  "), "project_status");
  const korean = propertyIdBase("프로젝트 상태");
  assert.match(korean, /^prop_[a-z0-9]+$/);
  assert.equal(propertyIdBase("프로젝트 상태"), korean);
  assert.notEqual(propertyIdBase("담당자"), korean);
  for (const id of [propertyIdBase("!!!"), korean, "constructor"]) {
    assert.equal(isValidPropertyId(id), true, id);
  }
  assert.equal(isValidPropertyId("Upper"), false);
  assert.equal(isValidPropertyId("-dash"), false);
  assert.equal(isValidPropertyId("a".repeat(49)), false);
  assert.equal(isValidPropertyId("a".repeat(48)), true);

  assert.deepEqual(collisionFreePropertyId("Owner", []), {
    id: "owner",
    base: "owner",
    collided: false,
  });
  assert.equal(collisionFreePropertyId("Owner", ["owner"]).id, "owner_2");
  assert.equal(collisionFreePropertyId("Owner", ["owner", "owner_2"]).id, "owner_3");
  assert.equal(collisionFreePropertyId("Owner", ["constructor"]).id, "owner");
  const longBase = "a".repeat(48);
  const suffixed = collisionFreePropertyId(longBase, [longBase]);
  assert.equal(suffixed.collided, true);
  assert.ok(suffixed.id.length <= 48);
  assert.equal(isValidPropertyId(suffixed.id), true);
  assert.equal(MAX_SELECT_OPTIONS, 40);
  assert.equal(MAX_PROPERTY_NAME, 60);
  assert.equal(MAX_OPTION_VALUE, 60);
});

test("property name, option and URL validation enforces catalog bounds", () => {
  assert.equal(validatePropertyName(" Owner "), true);
  assert.equal(validatePropertyName("a".repeat(60)), true);
  assert.equal(validatePropertyName("a".repeat(61)), false);
  assert.equal(validatePropertyName("😀".repeat(60)), true);
  assert.equal(validatePropertyName("😀".repeat(61)), false);
  assert.equal(validatePropertyName(""), false);
  assert.equal(validatePropertyName("   "), false);
  assert.equal(validatePropertyName("bad\u0000name"), false);
  assert.equal(validatePropertyName("bad\u0007name"), false);

  assert.equal(validatePropertyOptionValue("Done"), true);
  assert.equal(validatePropertyOptionValue("x".repeat(60)), true);
  assert.equal(validatePropertyOptionValue("x".repeat(61)), false);
  assert.equal(validatePropertyOptionValue(" spaced "), false);
  assert.equal(validatePropertyOptionValue("line\nbreak"), false);
  assert.equal(validatePropertyOptionValue(""), false);

  assert.equal(isSafeHttpUrl("https://example.invalid/a?b=1"), true);
  assert.equal(isSafeHttpUrl("http://localhost:8080/x"), true);
  assert.equal(isSafeHttpUrl(""), true);
  for (const bad of [
    "ftp://example.invalid",
    "javascript:alert(1)",
    "https://user:pass@example.invalid",
    "https://user@example.invalid",
    "https://example.invalid/a b",
    "https://example.invalid/a\nb",
    "not a url",
  ]) {
    assert.equal(isSafeHttpUrl(bad), false, bad);
  }
});
