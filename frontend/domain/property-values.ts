/** Pure property value validation, serialization and option helpers. */

import type {
  CollectionField,
  PropertyDefinition,
  PropertyOption,
  PropertyOptionColor,
  PropertyType,
} from "../contracts/properties";

const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;

export const MAX_MULTI_SELECT = 20;
export const MAX_PROPERTY_NAME = 60;
export const MAX_SELECT_OPTIONS = 40;
export const MAX_OPTION_VALUE = 60;
export const MAX_PROPERTY_ID = 48;
export const PROPERTY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/* ------------------------------- Titles / dates ----------------------------- */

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
    if ((ch.codePointAt(0) ?? 0) < 32) return { ok: false, title, reason: "control" };
  }
  return { ok: true, title, reason: null };
}

export function titleOk(raw: string): boolean {
  return titleValidation(raw).ok;
}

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

/* ------------------------------ Own-key helpers ----------------------------- */

/** Prototype-safe own-property read for values keyed by legal property IDs. */
export function ownValue(record: Record<string, unknown> | null | undefined, key: string): unknown {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  }
  return false;
}

export function optionColorFor(
  field: CollectionField | PropertyDefinition,
  value: string,
): PropertyOptionColor {
  return (field.options ?? []).find((o) => o.value === value)?.color ?? "gray";
}

export function mergeOptions(
  existing: PropertyDefinition,
  incoming: PropertyDefinition,
): PropertyDefinition {
  if (
    (existing.type !== "select" && existing.type !== "multi_select") ||
    existing.type !== incoming.type ||
    !Array.isArray(incoming.options)
  ) {
    return existing;
  }
  const seen = new Set((existing.options ?? []).map((o) => o.value));
  const merged = [...(existing.options ?? [])];
  for (const opt of incoming.options) {
    if (!seen.has(opt.value)) {
      seen.add(opt.value);
      merged.push(opt);
    }
  }
  return { ...existing, options: merged };
}

/* ---------------------------- Catalog identifiers ------------------------- */

export function isValidPropertyId(id: unknown): id is string {
  return typeof id === "string" && PROPERTY_ID_RE.test(id);
}

/** Deterministic ASCII property ID base; non-Latin names get a stable prop_<hash> fallback. */
export function propertyIdBase(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
    .replace(/^_+|_+$/g, "");
  if (ascii && /^[a-z0-9]/.test(ascii)) return ascii;
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return `prop_${hash.toString(36).padStart(1, "0").slice(0, 10)}`.slice(0, MAX_PROPERTY_ID);
}

export function collisionFreePropertyId(
  nameOrBase: string,
  existing: Iterable<string>,
): { id: string; base: string; collided: boolean } {
  const base = isValidPropertyId(nameOrBase) ? nameOrBase : propertyIdBase(nameOrBase);
  const taken = existing instanceof Set ? existing : new Set(existing);
  if (!taken.has(base)) return { id: base, base, collided: false };
  for (let n = 2; n <= 100000; n += 1) {
    const tail = `_${n}`;
    const candidate = `${base.slice(0, MAX_PROPERTY_ID - tail.length).replace(/[_-]+$/g, "")}${tail}`;
    if (isValidPropertyId(candidate) && !taken.has(candidate)) {
      return { id: candidate, base, collided: true };
    }
  }
  return { id: base, base, collided: true };
}

export function validatePropertyName(raw: string): boolean {
  const trimmed = raw.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= MAX_PROPERTY_NAME && !CONTROL_RE.test(trimmed);
}

export function validatePropertyOptionValue(raw: string): boolean {
  if (raw !== raw.trim()) return false;
  const length = [...raw].length;
  return length >= 1 && length <= MAX_OPTION_VALUE && !raw.includes("\0") && !CONTROL_RE.test(raw);
}

export function isSafeHttpUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const authority = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/* ---------------------------- Cell serialization --------------------------- */

export type CellError =
  | "invalid_list"
  | "invalid_option"
  | "unknown_option"
  | "invalid_checkbox"
  | "invalid_number"
  | "invalid_value"
  | "invalid_date"
  | "invalid_url"
  | "too_long";

export type CellSerializeResult = { ok: true; value: unknown } | { ok: false; error: CellError };

export function serializeCellValue(
  prop: Pick<CollectionField, "id" | "type" | "options">,
  raw: unknown,
  existing?: unknown,
): CellSerializeResult {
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
    const existingValues = Array.isArray(existing)
      ? existing.filter((v): v is string => typeof v === "string")
      : [];
    if (
      optionValues.length > 0 &&
      cleaned.some((v) => !optionValues.includes(v) && !existingValues.includes(v))
    ) {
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
    if (!isSafeHttpUrl(value)) return { ok: false, error: "invalid_url" };
    return { ok: true, value };
  }
  if (value.includes("\0")) return { ok: false, error: "invalid_value" };
  if (prop.type === "select") {
    if (CONTROL_RE.test(value)) return { ok: false, error: "invalid_option" };
    if (value.length > 60) return { ok: false, error: "invalid_option" };
    const optionValues = (prop.options || []).map((o) => o.value);
    if (
      optionValues.length > 0 &&
      !optionValues.includes(value) &&
      !(typeof existing === "string" && existing === value)
    ) {
      return { ok: false, error: "unknown_option" };
    }
    return { ok: true, value };
  }
  if ([...value].length > 300) return { ok: false, error: "too_long" };
  return { ok: true, value };
}

export function buildCellPatch(
  prop: Pick<CollectionField, "id" | "type" | "options">,
  raw: unknown,
  existing?: unknown,
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: CellError } {
  const result = serializeCellValue(prop, raw, existing);
  if (!result.ok) return result;
  return { ok: true, patch: { [prop.id]: result.value } };
}

/* --------------------- Document property commit preparation ---------------- */

export type PrepareValueResult =
  | { ok: true; value: unknown; unchanged: boolean }
  | { ok: false; code: CellError | "invalid_text" };

/** Validate a raw editor value for a document property against its definition. */
export function preparePropertyValue(
  def: Pick<PropertyDefinition, "id" | "type" | "options">,
  raw: unknown,
  baselineRaw: unknown,
  hasBaseline: boolean,
): PrepareValueResult {
  let value: unknown;
  if (def.type === "checkbox") {
    if (typeof raw !== "boolean") return { ok: false, code: "invalid_value" };
    value = raw;
  } else if (def.type === "multi_select") {
    const source = Array.isArray(raw) ? raw : [];
    const clean: string[] = [];
    for (const item of source) {
      const text = String(item ?? "").trim();
      if (!text) continue;
      if (clean.includes(text)) continue;
      if (!validatePropertyOptionValue(text)) return { ok: false, code: "invalid_option" };
      clean.push(text);
    }
    if (clean.length > MAX_MULTI_SELECT) return { ok: false, code: "invalid_list" };
    const options = (def.options ?? []).map((o) => o.value);
    if (options.length > 0) {
      const baselineValues = Array.isArray(baselineRaw) ? baselineRaw.map(String) : [];
      for (const item of clean) {
        if (!options.includes(item) && !baselineValues.includes(item)) {
          return { ok: false, code: "unknown_option" };
        }
      }
    }
    value = clean;
  } else if (def.type === "select") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else {
      if (!validatePropertyOptionValue(text)) return { ok: false, code: "invalid_option" };
      const options = (def.options ?? []).map((o) => o.value);
      if (options.length > 0 && !options.includes(text) && baselineRaw !== text) {
        return { ok: false, code: "unknown_option" };
      }
      value = text;
    }
  } else if (def.type === "number") {
    const text = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!text) {
      value = null;
    } else {
      const num = Number(text);
      if (!Number.isFinite(num)) return { ok: false, code: "invalid_number" };
      value = num;
    }
  } else if (def.type === "date") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) value = null;
    else if (!isValidDateString(text)) return { ok: false, code: "invalid_date" };
    else value = text;
  } else if (def.type === "url") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) value = null;
    else if (!isSafeHttpUrl(text)) return { ok: false, code: "invalid_url" };
    else value = text;
  } else {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      value = null;
    } else {
      if ([...text].length > 300 || /\p{Cc}/u.test(text))
        return { ok: false, code: "invalid_text" };
      value = text;
    }
  }
  let unchanged: boolean;
  if (value === null) {
    unchanged = !hasBaseline || baselineRaw === null || baselineRaw === undefined;
  } else if (Array.isArray(value) && value.length === 0) {
    unchanged = !hasBaseline || (Array.isArray(baselineRaw) && baselineRaw.length === 0);
  } else {
    unchanged = hasBaseline && valuesEqual(value, baselineRaw);
  }
  return { ok: true, value, unchanged };
}

export function displayForType(def: Pick<PropertyDefinition, "type">, raw: unknown): unknown {
  if (def.type === "checkbox") return raw === true;
  if (def.type === "multi_select") {
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  }
  if (def.type === "select" || def.type === "date" || def.type === "url" || def.type === "text") {
    return typeof raw === "string" ? raw : "";
  }
  if (def.type === "number") {
    return typeof raw === "number"
      ? String(raw)
      : raw === undefined || raw === null
        ? ""
        : String(raw);
  }
  return raw;
}

export function rawDisplay(prop: { type: PropertyType }, value: unknown): string {
  if (prop.type === "multi_select") return Array.isArray(value) ? value.join(", ") : "";
  if (value === undefined || value === null) return "";
  if (typeof value === "boolean") return String(value);
  return String(value);
}

export function displayTextForValue(
  def: { type?: PropertyType } | undefined,
  value: unknown,
): string {
  if (value === undefined || value === null) return "—";
  if (def?.type === "checkbox") return value ? "✓" : "—";
  if (Array.isArray(value)) return value.length > 0 ? value.map(String).join(", ") : "—";
  return String(value);
}

export function cloneFieldOptions(options: PropertyOption[] | undefined): PropertyOption[] {
  return (options ?? []).map((option) => ({ ...option }));
}
