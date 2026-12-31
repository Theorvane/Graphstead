/** Pure collection view, query payload, width and filter helpers. */

import type {
  CollectionQueryRequest,
  CollectionView,
  CollectionViewKind,
  CollectionViewType,
  FieldRef,
  FilterClause,
  FilterOp,
  SortSpec,
} from "../contracts/collections";
import type { CollectionField } from "../contracts/properties";
import { isValidDateString } from "./property-values.ts";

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

export function freshViewId(kind: CollectionViewKind, existing: Set<string>): string {
  let id = "";
  do {
    id = `v-${kind}-${freshSuffix()}`.slice(0, 64);
  } while (!isValidViewId(id) || existing.has(id));
  existing.add(id);
  return id;
}

export function cloneView(view: CollectionView): CollectionView {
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

/** Derive the four localized presets for collections with no stored views yet. */
export function derivePresetViews(
  properties: CollectionField[],
  lang: "ko" | "en" = "ko",
): CollectionView[] {
  const names =
    lang === "en"
      ? { table: "Table", board: "Board", gallery: "Gallery", list: "List" }
      : { table: "표", board: "보드", gallery: "갤러리", list: "목록" };
  const visible = properties.map((p) => p.id);
  return (["table", "board", "gallery", "list"] as const).map((kind) => ({
    id: `view-${kind}`,
    name: names[kind],
    kind,
    visible_properties: [...visible],
    widths: {},
    filters: [],
    filter_match: "and",
    sorts: [],
    group_by: null,
    date_property_id: null,
  }));
}

/** Repair legacy view IDs in place and map default IDs (kept for legacy fixtures). */
export function materializeViews(
  views: CollectionView[],
  defaultViewId: string | null,
): { views: CollectionView[]; defaultViewId: string | null; idMap: Record<string, string> } {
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

/* ------------------------------ Field references --------------------------- */

export function propertyFieldRef(id: string): FieldRef {
  return { kind: "property", id };
}

export function builtinFieldRef(name: "title" | "created" | "updated" | "position"): FieldRef {
  return { kind: "builtin", name };
}

export function fieldRefKey(ref: FieldRef): string {
  return ref.kind === "property" ? `property:${ref.id}` : `builtin:${ref.name}`;
}

export function parseFieldRefKey(key: string): FieldRef | null {
  if (key.startsWith("property:")) return propertyFieldRef(key.slice("property:".length));
  if (key.startsWith("builtin:")) {
    const name = key.slice("builtin:".length);
    if (name === "title" || name === "created" || name === "updated" || name === "position") {
      return builtinFieldRef(name);
    }
  }
  return null;
}

export const FILTER_OPS_BY_TYPE: Record<string, FilterOp[]> = {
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

/* ------------------------------- Query payload ------------------------------ */

export interface QueryInput {
  viewId?: string | null;
  page?: number;
  limit?: number;
  q?: string;
  filters?: FilterClause[];
  filterMatch?: "and" | "or";
  sorts?: SortSpec[];
  groupBy?: string | null;
  groupKey?: string | boolean | null;
  datePropertyId?: string | null;
  dateFrom?: string;
  dateTo?: string;
  undatedOnly?: boolean;
  lang?: "ko" | "en";
  expectedCollectionRev?: number;
  expectedContentRev?: number;
}

export function buildQueryPayload(input: QueryInput): CollectionQueryRequest {
  const payload: CollectionQueryRequest = {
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
  if (input.filters !== undefined) {
    payload.filters =
      clauses.length > 0 ? { match: input.filterMatch === "or" ? "or" : "and", clauses } : [];
  }
  if (input.filterMatch === "or") payload.filter_match = "or";
  const sorts = (input.sorts ?? []).slice(0, 3).map((sort) => ({
    field: { ...sort.field },
    direction: sort.direction,
  }));
  if (input.sorts !== undefined) payload.sorts = sorts;
  if (input.groupBy !== undefined) payload.group_by = input.groupBy;
  if (input.groupKey !== undefined) payload.group_key = input.groupKey;
  if (input.datePropertyId !== undefined) payload.date_property_id = input.datePropertyId;
  if (input.dateFrom) payload.date_from = input.dateFrom;
  if (input.dateTo) payload.date_to = input.dateTo;
  if (input.undatedOnly) payload.undated_only = true;
  if (input.lang) payload.lang = input.lang;
  if (input.expectedCollectionRev !== undefined) {
    payload.expected_collection_rev = input.expectedCollectionRev;
  }
  if (input.expectedContentRev !== undefined) {
    payload.expected_content_rev = input.expectedContentRev;
  }
  return payload;
}

export function fieldTypeFor(ref: FieldRef, properties: Map<string, CollectionField>): string {
  if (ref.kind === "builtin") {
    if (ref.name === "title") return "title";
    if (ref.name === "position") return "position";
    return ref.name;
  }
  return properties.get(ref.id)?.type ?? "text";
}

export function clauseIsComplete(
  clause: FilterClause,
  properties: Map<string, CollectionField>,
): boolean {
  if (clause.op === "is_empty" || clause.op === "is_not_empty") return true;
  const type = fieldTypeFor(clause.field, properties);
  const value = clause.value;
  if (clause.op === "between") {
    if (!Array.isArray(value) || value.length !== 2) return false;
    if (type === "number" || type === "position") {
      const [a, b] = value;
      if (typeof a !== "number" || typeof b !== "number") return false;
      if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return false;
      if (type === "position" && (!Number.isInteger(a) || !Number.isInteger(b) || a < 0)) {
        return false;
      }
      return true;
    }
    if (type === "date" || type === "created" || type === "updated") {
      return (
        typeof value[0] === "string" &&
        typeof value[1] === "string" &&
        isValidDateString(value[0]) &&
        isValidDateString(value[1]) &&
        value[0] <= value[1]
      );
    }
    return value.every((v) => String(v ?? "").length > 0);
  }
  if (clause.op === "in" || clause.op === "any" || clause.op === "all") {
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((v) => typeof v === "string" && v.trim().length > 0)
    );
  }
  if (type === "checkbox") return typeof value === "boolean";
  if (type === "number" || type === "position") {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (type === "date" || type === "created" || type === "updated") {
    return typeof value === "string" && isValidDateString(value);
  }
  return typeof value === "string" && value.trim().length > 0;
}

export function sortFieldExists(ref: FieldRef, properties: Map<string, CollectionField>): boolean {
  if (ref.kind === "property") return properties.has(ref.id);
  return ["title", "created", "updated", "position"].includes(ref.name);
}

/** Remove references to fields that no longer belong to the collection. */
export function sanitizeViewForProperties(
  view: CollectionView,
  properties: CollectionField[],
): CollectionView {
  const ids = new Set(properties.map((p) => p.id));
  const propMap = new Map(properties.map((p) => [p.id, p]));
  return {
    ...cloneView(view),
    visible_properties: view.visible_properties.filter((pid) => ids.has(pid)),
    widths: Object.fromEntries(
      Object.entries(view.widths)
        .filter(([pid]) => pid === "title" || ids.has(pid))
        .map(([pid, width]) => [pid, clampColumnWidth(pid, width)]),
    ),
    filters: view.filters.filter((clause) => {
      if (clause.field.kind === "property") return ids.has(clause.field.id);
      return ["title", "created", "updated", "position"].includes(clause.field.name);
    }),
    sorts: view.sorts
      .filter((s) => (s.field.kind === "property" ? ids.has(s.field.id) : true))
      .slice(0, 3),
    group_by: view.group_by && propMap.has(view.group_by) ? view.group_by : null,
    date_property_id:
      view.kind === "calendar"
        ? view.date_property_id && propMap.get(view.date_property_id)?.type === "date"
          ? view.date_property_id
          : null
        : view.date_property_id && propMap.has(view.date_property_id)
          ? view.date_property_id
          : null,
    filter_match: view.filter_match === "or" ? "or" : "and",
  };
}

export function viewKindLabel(kind: CollectionViewKind, t: (key: string) => string): string {
  return t(`collections.viewNames.${kind}`);
}

export function isViewType(kind: CollectionViewKind): kind is CollectionViewType {
  return kind === "table" || kind === "board" || kind === "gallery" || kind === "list";
}
