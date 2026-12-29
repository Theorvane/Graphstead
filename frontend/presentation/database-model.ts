import type {
  DatabaseFieldRef,
  DatabaseFilterClause,
  DatabaseFilterOp,
  DatabaseProperty,
  DatabaseQueryRequest,
  DatabaseSort,
  DatabaseView,
  DatabaseViewKind,
} from "../contracts/wiki";

/** Client mirror of app/domain/titles.py title_ok (NFC, trimmed, 1–180 chars, no path/bracket chars). */
export function normalizeTitle(raw: string): string {
  return raw.normalize("NFC").trim();
}

export function titleValidation(
  raw: string,
): { ok: true; title: string; reason: null } | { ok: false; title: string; reason: string } {
  const title = normalizeTitle(raw);
  if (!title) return { ok: false, title, reason: "empty" };
  if ([...title].length > 180) return { ok: false, title, reason: "length" };
  if (
    title.startsWith(".") ||
    title.includes("/") ||
    title.includes("\\") ||
    title.includes("\0") ||
    title.includes("[[") ||
    title.includes("]]")
  ) {
    return { ok: false, title, reason: "path" };
  }
  for (const ch of title) {
    if (ch.codePointAt(0)! < 32) return { ok: false, title, reason: "control" };
  }
  if (title.includes("\0")) return { ok: false, title, reason: "control" };
  return { ok: true, title, reason: null };
}

export function titleOk(raw: string): boolean {
  return titleValidation(raw).ok;
}

/* ------------------------------- Pure date math ------------------------------ */

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

export function parseDateParts(value: string): DateParts | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

export function isValidDateString(value: string): boolean {
  return parseDateParts(value) !== null;
}

export function formatDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 0 = Sunday … 6 = Saturday. Pure Gregorian arithmetic; never creates a Date. */
export function weekdayOfDate(year: number, month: number, day: number): number {
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  let y = year;
  if (month < 3) y -= 1;
  return (
    (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + offsets[month - 1] + day) %
    7
  );
}

export function addDays(year: number, month: number, day: number, delta: number): DateParts {
  let y = year;
  let m = month;
  let d = day;
  const step = delta >= 0 ? 1 : -1;
  let remaining = Math.abs(delta);
  while (remaining > 0) {
    d += step;
    if (d < 1) {
      m -= 1;
      if (m < 1) {
        m = 12;
        y -= 1;
      }
      d = daysInMonth(y, m);
    } else if (d > daysInMonth(y, m)) {
      d = 1;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    remaining -= 1;
  }
  return { year: y, month: m, day: d };
}

export function addMonths(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const zero = year * 12 + (month - 1) + delta;
  return { year: Math.floor(zero / 12), month: (((zero % 12) + 12) % 12) + 1 };
}

export function calendarMonthCells(
  year: number,
  month: number,
  weekStartsOn: 0 | 1 = 0,
): (string | null)[] {
  const firstWeekday = weekdayOfDate(year, month, 1);
  const offset = (firstWeekday - weekStartsOn + 7) % 7;
  const total = daysInMonth(year, month);
  const used = offset + total;
  const cellCount = Math.ceil(used / 7) * 7;
  const cells: (string | null)[] = [];
  for (let i = 0; i < offset; i++) cells.push(null);
  for (let day = 1; day <= total; day++) cells.push(formatDate(year, month, day));
  while (cells.length < cellCount) cells.push(null);
  return cells;
}

export function todayLocalDate(now: Date = new Date()): string {
  return formatDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/* ------------------------------- View helpers -------------------------------- */

export function isValidViewId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) && !id.startsWith("legacy-");
}

let viewCounter = 0;
function freshSuffix(): string {
  const bytes = new Uint8Array(4);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  viewCounter += 1;
  return `${Date.now().toString(36)}${viewCounter.toString(36)}`.slice(-8);
}

export function freshViewId(kind: DatabaseViewKind, existing: Set<string>): string {
  let id = "";
  do {
    id = `v-${kind}-${freshSuffix()}`.slice(0, 64);
  } while (!isValidViewId(id) || existing.has(id));
  existing.add(id);
  return id;
}

function cloneView(view: DatabaseView): DatabaseView {
  return {
    id: view.id,
    name: view.name,
    kind: view.kind,
    visible_properties: [...(view.visible_properties || [])],
    widths: { ...(view.widths || {}) },
    filters: (view.filters || []).map((clause) => ({
      field: { ...clause.field },
      op: clause.op,
      value: Array.isArray(clause.value) ? [...clause.value] : clause.value,
    })),
    filter_match: view.filter_match === "or" ? "or" : "and",
    sorts: (view.sorts || []).map((sort) => ({
      field: { ...sort.field },
      direction: sort.direction,
    })),
    group_by: view.group_by ?? null,
    date_property_id: view.date_property_id ?? null,
  };
}

export function materializeViews(
  views: DatabaseView[],
  defaultViewId: string | null,
): { views: DatabaseView[]; defaultViewId: string | null; idMap: Record<string, string> } {
  const existing = new Set(views.filter((v) => isValidViewId(v.id)).map((v) => v.id));
  const idMap: Record<string, string> = {};
  const out = views.map((raw) => {
    const view = cloneView(raw);
    if (!isValidViewId(view.id)) {
      const next = freshViewId(view.kind, existing);
      idMap[view.id] = next;
      view.id = next;
    }
    return view;
  });
  const mappedDefault =
    defaultViewId && idMap[defaultViewId]
      ? idMap[defaultViewId]
      : defaultViewId && out.some((v) => v.id === defaultViewId)
        ? defaultViewId
        : null;
  return { views: out, defaultViewId: mappedDefault, idMap };
}

export function clampColumnWidth(propId: string, width: number): number {
  const min = propId === "title" ? 180 : 96;
  return Math.max(min, Math.min(640, Math.round(width)));
}

export function defaultColumnWidth(propId: string): number {
  return propId === "title" ? 260 : 160;
}

/* ---------------------------- Cell value serialization ----------------------- */

export type CellSerializeResult = { ok: true; value: unknown } | { ok: false; error: string };

export const MAX_MULTI_SELECT = 20;
const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;

export function serializeCellValue(prop: DatabaseProperty, raw: unknown): CellSerializeResult {
  if (prop.type === "multi_select") {
    let items: string[];
    if (raw === null || raw === undefined) items = [];
    else if (Array.isArray(raw)) items = raw.map((v) => String(v));
    else if (typeof raw === "string") items = raw.split(",");
    else return { ok: false, error: "invalid_list" };
    const cleaned: string[] = [];
    for (const item of items) {
      const value = item.trim();
      if (!value) continue;
      if (value.length > 60 || value.includes("\0") || CONTROL_RE.test(value)) {
        return { ok: false, error: "invalid_option" };
      }
      if (!cleaned.includes(value)) cleaned.push(value);
    }
    if (cleaned.length > MAX_MULTI_SELECT) return { ok: false, error: "invalid_list" };
    const optionValues = (prop.options || []).map((o) => o.value);
    if (optionValues.length > 0 && cleaned.some((v) => !optionValues.includes(v))) {
      return { ok: false, error: "unknown_option" };
    }
    return { ok: true, value: cleaned };
  }
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (prop.type === "checkbox") {
    if (typeof raw !== "boolean") return { ok: false, error: "invalid_checkbox" };
    return { ok: true, value: raw };
  }
  if (typeof raw === "string" && raw.trim() === "") return { ok: true, value: null };
  if (prop.type === "number") {
    if (typeof raw === "boolean") return { ok: false, error: "invalid_number" };
    const num =
      typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
    if (!Number.isFinite(num)) return { ok: false, error: "invalid_number" };
    return { ok: true, value: num };
  }
  if (typeof raw !== "string") return { ok: false, error: "invalid_value" };
  const value = raw.trim();
  if (prop.type === "date") {
    return isValidDateString(value) ? { ok: true, value } : { ok: false, error: "invalid_date" };
  }
  if (prop.type === "url") {
    if (/[\s]/.test(value) || /[\u0000-\u001f]/.test(value)) {
      return { ok: false, error: "invalid_url" };
    }
    try {
      const parsed = new URL(value);
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password
      ) {
        return { ok: false, error: "invalid_url" };
      }
    } catch {
      return { ok: false, error: "invalid_url" };
    }
    return { ok: true, value };
  }
  if (value.includes("\0")) return { ok: false, error: "invalid_value" };
  if (prop.type === "select") {
    if (CONTROL_RE.test(value)) return { ok: false, error: "invalid_option" };
    if (value.length > 60) return { ok: false, error: "invalid_option" };
    const optionValues = (prop.options || []).map((o) => o.value);
    if (optionValues.length > 0 && !optionValues.includes(value)) {
      return { ok: false, error: "unknown_option" };
    }
    return { ok: true, value };
  }
  if ([...value].length > 300) return { ok: false, error: "too_long" };
  return { ok: true, value };
}

export function buildCellPatch(
  prop: DatabaseProperty,
  raw: unknown,
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  const result = serializeCellValue(prop, raw);
  if (!result.ok) return result;
  return { ok: true, patch: { [prop.id]: result.value } };
}

/* ------------------------------- Query payload ------------------------------- */

export interface DatabaseQueryInput {
  viewId?: string | null;
  page?: number;
  limit?: number;
  q?: string;
  filters?: DatabaseFilterClause[];
  filterMatch?: "and" | "or";
  sorts?: DatabaseSort[];
  groupBy?: string | null;
  groupKey?: string | boolean | null;
  datePropertyId?: string | null;
  dateFrom?: string;
  dateTo?: string;
  undatedOnly?: boolean;
  lang?: "ko" | "en";
  expectedRev?: number;
  expectedContentRev?: number;
}

export function propertyFieldRef(id: string): DatabaseFieldRef {
  return { kind: "property", id };
}

export function builtinFieldRef(
  name: "title" | "created" | "updated" | "position",
): DatabaseFieldRef {
  return { kind: "builtin", name };
}

export function fieldRefKey(ref: DatabaseFieldRef): string {
  return ref.kind === "property" ? `property:${ref.id}` : `builtin:${ref.name}`;
}

export function parseFieldRefKey(key: string): DatabaseFieldRef | null {
  if (key.startsWith("property:")) return propertyFieldRef(key.slice("property:".length));
  if (key.startsWith("builtin:")) {
    const name = key.slice("builtin:".length);
    if (name === "title" || name === "created" || name === "updated" || name === "position") {
      return builtinFieldRef(name);
    }
  }
  return null;
}

export function buildQueryPayload(input: DatabaseQueryInput): DatabaseQueryRequest {
  const payload: DatabaseQueryRequest = {
    page: Math.max(1, Math.trunc(input.page ?? 1)),
    limit: Math.max(1, Math.min(500, Math.trunc(input.limit ?? 50))),
  };
  if (input.viewId) payload.view_id = input.viewId;
  const q = (input.q ?? "").trim();
  if (q) payload.q = q;
  const clauses = (input.filters ?? []).slice(0, 12).map((clause) => ({
    field: { ...clause.field },
    op: clause.op,
    value: Array.isArray(clause.value) ? [...clause.value] : clause.value,
  }));
  if (clauses.length > 0) {
    payload.filters = { match: input.filterMatch === "or" ? "or" : "and", clauses };
  }
  if (input.filterMatch === "or") payload.filter_match = "or";
  const sorts = (input.sorts ?? []).slice(0, 3).map((sort) => ({
    field: { ...sort.field },
    direction: sort.direction,
  }));
  if (sorts.length > 0) payload.sorts = sorts;
  if (input.groupBy !== undefined) payload.group_by = input.groupBy;
  if (input.groupKey !== undefined) payload.group_key = input.groupKey;
  if (input.datePropertyId !== undefined) payload.date_property_id = input.datePropertyId;
  if (input.dateFrom) payload.date_from = input.dateFrom;
  if (input.dateTo) payload.date_to = input.dateTo;
  if (input.undatedOnly) payload.undated_only = true;
  if (input.lang) payload.lang = input.lang;
  if (input.expectedRev !== undefined) payload.expected_rev = input.expectedRev;
  if (input.expectedContentRev !== undefined)
    payload.expected_content_rev = input.expectedContentRev;
  return payload;
}

export const FILTER_OPS_BY_TYPE: Record<string, DatabaseFilterOp[]> = {
  text: ["contains", "equals", "not_equals", "is_empty", "is_not_empty"],
  url: ["contains", "equals", "not_equals", "is_empty", "is_not_empty"],
  title: ["contains", "equals", "not_equals", "is_empty", "is_not_empty"],
  select: ["equals", "not_equals", "in", "is_empty", "is_not_empty"],
  multi_select: ["any", "all", "is_empty", "is_not_empty"],
  checkbox: ["equals", "not_equals"],
  number: ["equals", "not_equals", "gt", "gte", "lt", "lte", "between", "is_empty", "is_not_empty"],
  position: ["equals", "not_equals", "gt", "gte", "lt", "lte", "between"],
  date: ["equals", "not_equals", "gt", "gte", "lt", "lte", "between", "is_empty", "is_not_empty"],
  created: ["equals", "not_equals", "gt", "gte", "lt", "lte", "between"],
  updated: ["equals", "not_equals", "gt", "gte", "lt", "lte", "between"],
};
