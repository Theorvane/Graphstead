/** Pure note-template grammar, preview, save-as mapping and field validation. */

import type { NoteTemplateFields } from "../contracts/note-templates";
import type { PropertyDefinition } from "../contracts/properties";
import { COVER_PRESET_IDS, isPresetCover } from "./cover.ts";
import { serializeCellValue, titleValidation } from "./property-values.ts";

export const MAX_TEMPLATE_NAME = 100;
export const MAX_TEMPLATE_DESCRIPTION = 500;
export const MAX_TITLE_PATTERN = 512;
export const MAX_TEMPLATE_BODY_BYTES = 262144;
export const MAX_TEMPLATE_ICON = 16;
export const MAX_TEMPLATE_PROPERTIES = 30;
export const MAX_TEMPLATE_PROPERTIES_BYTES = 65536;
export const MAX_TEMPLATE_COLLECTIONS = 20;
export const MAX_TEMPLATE_TITLE = 180;
export const MAX_TEMPLATE_TIMEZONE = 64;
export const DEFAULT_TEMPLATE_TIMEZONE = "UTC";
export const DEFAULT_TITLE_FALLBACK = "Untitled";

const TOKEN_NAMES = new Set(["date", "time", "title"]);
const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;
const UNICODE_CONTROL_CATEGORY_RE = /^\p{Cc}$/u;
const UNICODE_FORMAT_CATEGORY_RE = /^\p{Cf}$/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}\p{Cf}]/u;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class TemplateRuleError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "TemplateRuleError";
    this.code = code;
  }
}

function isControl(codePoint: number): boolean {
  if (codePoint < 32 || (codePoint >= 127 && codePoint <= 159)) return true;
  return false;
}

function codePointCount(value: string): number {
  return [...value].length;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function canonicalTemplateUuid(value: unknown): string {
  if (typeof value !== "string" || !CANONICAL_UUID_RE.test(value)) {
    throw new TemplateRuleError("template_invalid");
  }
  return value;
}

/* ------------------------------- Pattern scanner ---------------------------- */

export type PatternSegment =
  { kind: "literal"; value: string } | { kind: "token"; token: "date" | "time" | "title" };

/** Single left-to-right case-sensitive scanner over the closed template grammar. */
export function scanTitlePattern(pattern: string): PatternSegment[] {
  if (typeof pattern !== "string") throw new TemplateRuleError("template_invalid");
  if (codePointCount(pattern) > MAX_TITLE_PATTERN) {
    throw new TemplateRuleError("template_invalid");
  }
  for (const ch of pattern) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isControl(cp) || ch === "\r" || ch === "\n") {
      throw new TemplateRuleError("template_invalid");
    }
  }
  const segments: PatternSegment[] = [];
  let literal = "";
  let i = 0;
  const flush = () => {
    if (literal) {
      segments.push({ kind: "literal", value: literal });
      literal = "";
    }
  };
  while (i < pattern.length) {
    if (pattern.startsWith("{{{{", i)) {
      literal += "{{";
      i += 4;
      continue;
    }
    if (pattern.startsWith("}}}}", i)) {
      literal += "}}";
      i += 4;
      continue;
    }
    if (pattern.startsWith("{{", i)) {
      const end = pattern.indexOf("}}", i + 2);
      if (end < 0) throw new TemplateRuleError("template_pattern_invalid");
      const token = pattern.slice(i + 2, end);
      if (!TOKEN_NAMES.has(token)) {
        throw new TemplateRuleError("template_pattern_invalid");
      }
      flush();
      segments.push({ kind: "token", token: token as "date" | "time" | "title" });
      i = end + 2;
      continue;
    }
    if (pattern.startsWith("}}", i)) {
      throw new TemplateRuleError("template_pattern_invalid");
    }
    literal += pattern[i];
    i += 1;
  }
  flush();
  return segments;
}

export function patternHasTitleToken(pattern: string): boolean {
  try {
    return scanTitlePattern(pattern).some(
      (segment) => segment.kind === "token" && segment.token === "title",
    );
  } catch {
    return false;
  }
}

export function escapeTitleLiteral(title: string): string {
  if (typeof title !== "string") return "";
  let out = "";
  let i = 0;
  while (i < title.length) {
    if (title.startsWith("{{", i)) {
      out += "{{{{";
      i += 2;
    } else if (title.startsWith("}}", i)) {
      out += "}}}}";
      i += 2;
    } else {
      out += title[i];
      i += 1;
    }
  }
  return out;
}

export interface TitlePreviewInput {
  title?: string;
  date: string;
  time: string;
}

function renderSegments(segments: PatternSegment[], title: string, date: string, time: string) {
  let out = "";
  for (const segment of segments) {
    if (segment.kind === "literal") out += segment.value;
    else if (segment.token === "date") out += date;
    else if (segment.token === "time") out += time;
    else out += title;
  }
  return out;
}

function validateTitleInput(raw: string | undefined): string {
  const value = raw ?? "";
  if (typeof value !== "string") throw new TemplateRuleError("template_title_invalid");
  if (value.includes("\0") || codePointCount(value) > MAX_TEMPLATE_TITLE) {
    throw new TemplateRuleError("template_title_invalid");
  }
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0 && cp < 32) || (cp >= 127 && cp <= 159) || UNICODE_FORMAT_CATEGORY_RE.test(ch)) {
      throw new TemplateRuleError("template_title_invalid");
    }
  }
  return value;
}

/** Render a pattern once from supplied date/time strings; replacement is opaque. */
export function renderTitlePreview(pattern: string, input: TitlePreviewInput): string {
  const segments = scanTitlePattern(pattern);
  const rawTitle = validateTitleInput(input.title);
  const titleValue = rawTitle.trim() || DEFAULT_TITLE_FALLBACK;
  let expanded = renderSegments(segments, titleValue, input.date, input.time);
  if (!expanded.trim()) expanded = DEFAULT_TITLE_FALLBACK;
  const validation = titleValidation(expanded);
  if (!validation.ok) throw new TemplateRuleError("template_title_invalid");
  return validation.title;
}

export function validateTitlePatternForSave(pattern: string): void {
  const segments = scanTitlePattern(pattern);
  let sample = renderSegments(segments, "Title", "2000-01-01", "00:00");
  if (!sample.trim()) sample = DEFAULT_TITLE_FALLBACK;
  const validation = titleValidation(sample);
  if (!validation.ok) throw new TemplateRuleError("template_pattern_invalid");
}

export interface ZonedDateTimeParts {
  date: string;
  time: string;
}

/** Format one instant in an IANA zone with Gregorian calendar and Latin digits. */
export function zonedDateTimeParts(instant: Date, timeZone: string): ZonedDateTimeParts {
  if (
    typeof timeZone !== "string" ||
    !timeZone ||
    timeZone.length > MAX_TEMPLATE_TIMEZONE ||
    WHITESPACE_OR_CONTROL_RE.test(timeZone)
  ) {
    throw new TemplateRuleError("template_timezone_invalid");
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    throw new TemplateRuleError("template_timezone_invalid");
  }
  const parts = formatter.formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const year = pick("year").padStart(4, "0");
  const month = pick("month").padStart(2, "0");
  const day = pick("day").padStart(2, "0");
  const hour = pick("hour").padStart(2, "0");
  const minute = pick("minute").padStart(2, "0");
  if (!year || !month || !day || !hour || !minute) {
    throw new TemplateRuleError("template_timezone_invalid");
  }
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

export function resolvedBrowserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone && zone.length <= MAX_TEMPLATE_TIMEZONE) {
      zonedDateTimeParts(new Date(), zone);
      return zone;
    }
  } catch {}
  return DEFAULT_TEMPLATE_TIMEZONE;
}

export function previewTitleForInstant(
  pattern: string,
  title: string,
  instant: Date,
  timeZone: string,
): { title: string; parts: ZonedDateTimeParts } {
  const parts = zonedDateTimeParts(instant, timeZone);
  const rendered = renderTitlePreview(pattern, {
    title,
    date: parts.date,
    time: parts.time,
  });
  return { title: rendered, parts };
}

/* ------------------------------- Field validation --------------------------- */

function validateName(value: string): string {
  if (typeof value !== "string") throw new TemplateRuleError("template_invalid");
  const name = value.normalize("NFC").trim();
  if (codePointCount(name) < 1 || codePointCount(name) > MAX_TEMPLATE_NAME) {
    throw new TemplateRuleError("template_invalid");
  }
  for (const ch of name) {
    if (CONTROL_RE.test(ch) || ch === "\r" || ch === "\n") {
      throw new TemplateRuleError("template_invalid");
    }
  }
  return name;
}

function validateDescription(value: string): string {
  if (typeof value !== "string") throw new TemplateRuleError("template_invalid");
  if (codePointCount(value) > MAX_TEMPLATE_DESCRIPTION) {
    throw new TemplateRuleError("template_invalid");
  }
  for (const ch of value) {
    if (ch === "\n" || ch === "\r" || ch === "\t") continue;
    if (CONTROL_RE.test(ch)) throw new TemplateRuleError("template_invalid");
  }
  return value;
}

function validateIcon(value: string): string {
  if (typeof value !== "string") throw new TemplateRuleError("template_invalid");
  if (value.length > MAX_TEMPLATE_ICON || value.includes("\0")) {
    throw new TemplateRuleError("template_invalid");
  }
  for (const ch of value) {
    if (CONTROL_RE.test(ch)) throw new TemplateRuleError("template_invalid");
  }
  return value;
}

function validateCover(value: string): string {
  if (typeof value !== "string") throw new TemplateRuleError("template_invalid");
  if (value === "") return "";
  if (value.startsWith("cover:") && /^cover:[0-9a-f]{32}$/.test(value)) {
    throw new TemplateRuleError("template_photo_unsupported");
  }
  if (!isPresetCover(value)) throw new TemplateRuleError("template_invalid");
  return value;
}

function validateBody(value: string): string {
  if (typeof value !== "string") throw new TemplateRuleError("template_invalid");
  if (value.includes("\0")) throw new TemplateRuleError("template_invalid");
  for (const ch of value) {
    if (ch === "\t" || ch === "\n" || ch === "\r") continue;
    if (UNICODE_CONTROL_CATEGORY_RE.test(ch)) {
      throw new TemplateRuleError("template_invalid");
    }
  }
  if (utf8ByteLength(value) > MAX_TEMPLATE_BODY_BYTES) {
    throw new TemplateRuleError("template_too_large");
  }
  return value;
}

function validateCollectionIds(value: string[]): string[] {
  if (!Array.isArray(value) || value.length > MAX_TEMPLATE_COLLECTIONS) {
    throw new TemplateRuleError("template_invalid");
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    const cid = canonicalTemplateUuid(item);
    if (seen.has(cid)) throw new TemplateRuleError("template_invalid");
    seen.add(cid);
    ids.push(cid);
  }
  ids.sort();
  return ids;
}

export function validateTemplateProperties(
  values: Record<string, unknown>,
  definitions: readonly PropertyDefinition[],
): Record<string, unknown> {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new TemplateRuleError("template_property_invalid");
  }
  const keys = Object.keys(values);
  if (keys.length > MAX_TEMPLATE_PROPERTIES) {
    throw new TemplateRuleError("template_property_invalid");
  }
  const byId = new Map(definitions.map((def) => [def.id, def]));
  const clean: Record<string, unknown> = {};
  for (const key of [...keys].sort()) {
    const def = byId.get(key);
    if (!def) throw new TemplateRuleError("template_property_invalid");
    const value = values[key];
    if (value === null || value === undefined) {
      throw new TemplateRuleError("template_property_invalid");
    }
    const defShape = {
      id: def.id,
      type: def.type,
      options: def.options ?? [],
    };
    const serialized = serializeCellValue(defShape, value);
    if (!serialized.ok || serialized.value === null) {
      throw new TemplateRuleError("template_property_invalid");
    }
    if (def.type === "text" || def.type === "select") {
      if (typeof serialized.value !== "string") {
        throw new TemplateRuleError("template_property_invalid");
      }
      if (serialized.value.includes("\0") || CONTROL_RE.test(serialized.value)) {
        throw new TemplateRuleError("template_property_invalid");
      }
      if (value !== value.toString().trim()) {
        if (typeof value !== "string" || value !== value.trim()) {
          throw new TemplateRuleError("template_property_invalid");
        }
      }
    }
    clean[key] = serialized.value;
  }
  const encoded = JSON.stringify(clean);
  if (utf8ByteLength(encoded) > MAX_TEMPLATE_PROPERTIES_BYTES) {
    throw new TemplateRuleError("template_property_invalid");
  }
  return clean;
}

export function validateTemplateFields(
  fields: NoteTemplateFields,
  definitions: readonly PropertyDefinition[] = [],
): NoteTemplateFields {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new TemplateRuleError("template_invalid");
  }
  const name = validateName(fields.name);
  const description = validateDescription(fields.description);
  const title_pattern = fields.title_pattern;
  if (typeof title_pattern !== "string" || title_pattern === null) {
    throw new TemplateRuleError("template_invalid");
  }
  validateTitlePatternForSave(title_pattern);
  const body = validateBody(fields.body);
  const icon = validateIcon(fields.icon);
  const cover = validateCover(fields.cover);
  const properties = validateTemplateProperties(fields.properties ?? {}, definitions);
  const collection_ids = validateCollectionIds(fields.collection_ids ?? []);
  return {
    name,
    description,
    title_pattern,
    body,
    icon,
    cover,
    properties,
    collection_ids,
  };
}

/* ------------------------------- Save-as mapping ---------------------------- */

export interface SaveAsSourceNote {
  id: string;
  title: string;
  body: string;
  icon?: string;
  cover?: string;
}

export interface SaveAsSourceProperties {
  properties: Record<string, unknown>;
  collections: readonly { id: string }[];
}

export interface SaveAsTemplateDraft {
  fields: NoteTemplateFields;
  coverOmitted: boolean;
  sourceId: string;
  sourceTitle: string;
}

function clonePropertyValues(properties: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(properties)) {
    const value = properties[key];
    if (Array.isArray(value)) out[key] = value.map((item) => item);
    else out[key] = value;
  }
  return out;
}

/** Build a reviewed save-as prefill without truncating oversized source data. */
export function noteToTemplateDraft(
  note: SaveAsSourceNote,
  props: SaveAsSourceProperties,
): SaveAsTemplateDraft {
  const rawCover = note.cover ?? "";
  const coverOmitted = Boolean(rawCover && !isPresetCover(rawCover));
  const cover = isPresetCover(rawCover) ? rawCover : "";
  const ids = Array.from(new Set((props.collections ?? []).map((item) => item.id))).sort();
  return {
    fields: {
      name: note.title,
      description: "",
      title_pattern: escapeTitleLiteral(note.title),
      body: note.body,
      icon: note.icon ?? "",
      cover,
      properties: clonePropertyValues(props.properties ?? {}),
      collection_ids: ids,
    },
    coverOmitted,
    sourceId: note.id,
    sourceTitle: note.title,
  };
}

export function templateCoverOptions(): readonly string[] {
  return COVER_PRESET_IDS;
}
