/** Pure exact-decimal summary formatting and per-view preference helpers. */
import type {
  CollectionSummaryEntry,
  CollectionSummaryOp,
  CollectionSummaryPreference,
  CollectionSummarySelection,
  CollectionView,
} from "../../contracts/collections";
import type { CollectionField } from "../../contracts/properties";
import type { CollectionSummaryCopy } from "./collection-summary-copy";

const CANONICAL_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const MAX_FULL_DISPLAY = 40;

export const SUMMARY_OP_OPTIONS: readonly CollectionSummarySelection[] = [
  "none",
  "sum",
  "avg",
  "populated_count",
];

export function isSummaryOp(value: unknown): value is CollectionSummaryOp {
  return value === "sum" || value === "avg" || value === "populated_count";
}

function numericPropertyIds(properties: readonly CollectionField[]): Set<string> {
  return new Set(properties.filter((prop) => prop.type === "number").map((prop) => prop.id));
}

export interface FormattedSummaryValue {
  display: string;
  exact: string;
  empty: boolean;
}

/** Keep the server's canonical decimal digits verbatim; abbreviate only very long strings. */
export function displayCanonicalDecimal(raw: string): { display: string; exact: string } {
  if (raw.length <= MAX_FULL_DISPLAY) return { display: raw, exact: raw };
  const head = raw.slice(0, 12);
  const tail = raw.slice(-8);
  return { display: `${head}…${tail}`, exact: raw };
}

export function formatSummaryEntry(
  entry: CollectionSummaryEntry | null | undefined,
  op: CollectionSummaryOp,
  copy: CollectionSummaryCopy,
): FormattedSummaryValue | null {
  if (!entry) return null;
  if (op === "populated_count") {
    const value = entry.value;
    if (typeof value === "number" && Number.isInteger(value)) {
      return { display: String(value), exact: String(value), empty: false };
    }
    if (typeof entry.populated_count === "number" && Number.isInteger(entry.populated_count)) {
      const count = String(entry.populated_count);
      return { display: count, exact: count, empty: false };
    }
    return { display: copy.emptyShort, exact: copy.empty, empty: true };
  }
  if (entry.value === null) {
    return { display: copy.emptyShort, exact: copy.empty, empty: true };
  }
  if (typeof entry.value !== "string" || !CANONICAL_DECIMAL_RE.test(entry.value)) {
    return { display: copy.emptyShort, exact: copy.empty, empty: true };
  }
  const { display, exact } = displayCanonicalDecimal(entry.value);
  return { display, exact, empty: false };
}

export function viewSummarySpecs(
  view: CollectionView | null | undefined,
  properties?: readonly CollectionField[],
): CollectionSummaryPreference[] {
  const numeric = properties ? numericPropertyIds(properties) : null;
  const seen = new Set<string>();
  const specs: CollectionSummaryPreference[] = [];
  for (const raw of view?.summaries ?? []) {
    if (!raw || typeof raw.property_id !== "string" || seen.has(raw.property_id)) continue;
    if (!isSummaryOp(raw.op)) continue;
    if (numeric && !numeric.has(raw.property_id)) continue;
    seen.add(raw.property_id);
    specs.push({ property_id: raw.property_id, op: raw.op });
  }
  return specs;
}

export function summaryOpFor(
  view: CollectionView | null | undefined,
  propertyId: string,
): CollectionSummarySelection {
  return view?.summaries?.find((entry) => entry.property_id === propertyId)?.op ?? "none";
}

export function withSummaryOp(
  view: CollectionView,
  propertyId: string,
  op: CollectionSummarySelection,
): CollectionView {
  const rest = (view.summaries ?? []).filter((entry) => entry.property_id !== propertyId);
  return {
    ...view,
    summaries: op === "none" ? rest : [...rest, { property_id: propertyId, op }],
  };
}

export function findSummaryEntry(
  entries: CollectionSummaryEntry[] | undefined,
  propertyId: string,
  op: CollectionSummarySelection,
): CollectionSummaryEntry | null {
  if (!Array.isArray(entries) || op === "none") return null;
  return entries.find((entry) => entry.property_id === propertyId && entry.op === op) ?? null;
}
