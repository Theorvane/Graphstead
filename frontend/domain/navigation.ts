/** Pure workspace-navigation preference helpers and optimistic projections. */

import type { NavigationPatch, NavigationPreferences, SectionId } from "../contracts/wiki";

export const DEFAULT_SECTION_ORDER: readonly SectionId[] = [
  "favorites",
  "recent",
  "shared",
  "collections",
  "pages",
];
export const MAX_PINNED_NOTES = 100;
export const MAX_RECENT_NOTES = 50;
export const RECENT_PREVIEW_COUNT = 5;

const SECTION_SET = new Set<string>(DEFAULT_SECTION_ORDER);

export function defaultNavigationPreferences(): NavigationPreferences {
  return {
    rev: 0,
    updated_at: null,
    pinned_note_ids: [],
    recent_note_ids: [],
    recent_enabled: true,
    section_order: [...DEFAULT_SECTION_ORDER],
    section_collapsed: [],
    section_hidden: [],
    landing_note_id: null,
  };
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function isUniqueSectionList(value: unknown, exact: boolean): value is SectionId[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !SECTION_SET.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return exact ? seen.size === DEFAULT_SECTION_ORDER.length : true;
}

export function validateNavigationPreferences(value: unknown): NavigationPreferences | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<NavigationPreferences>;
  if (typeof v.rev !== "number" || !Number.isSafeInteger(v.rev) || v.rev < 0) return null;
  if (v.updated_at !== null && typeof v.updated_at !== "string") return null;
  if (!isStringArray(v.pinned_note_ids) || v.pinned_note_ids.length > MAX_PINNED_NOTES) return null;
  if (!isStringArray(v.recent_note_ids) || v.recent_note_ids.length > MAX_RECENT_NOTES) return null;
  if (typeof v.recent_enabled !== "boolean") return null;
  if (!isUniqueSectionList(v.section_order, true)) return null;
  if (!isUniqueSectionList(v.section_collapsed, false)) return null;
  if (!isUniqueSectionList(v.section_hidden, false)) return null;
  if (v.landing_note_id !== null && (typeof v.landing_note_id !== "string" || !v.landing_note_id))
    return null;
  return {
    rev: v.rev,
    updated_at: v.updated_at,
    pinned_note_ids: [...v.pinned_note_ids],
    recent_note_ids: [...v.recent_note_ids],
    recent_enabled: v.recent_enabled,
    section_order: [...v.section_order],
    section_collapsed: [...v.section_collapsed],
    section_hidden: [...v.section_hidden],
    landing_note_id: v.landing_note_id,
  };
}

export function toggleFavoriteIds(
  ids: readonly string[],
  noteId: string,
  desired: boolean,
): string[] {
  const without = ids.filter((id) => id !== noteId);
  if (!desired) return without;
  if (ids.includes(noteId)) return [...ids];
  if (without.length >= MAX_PINNED_NOTES) return [...ids];
  return [noteId, ...without];
}

export function applyNavigationPatch(
  base: NavigationPreferences,
  patch: Omit<NavigationPatch, "expected_rev">,
): NavigationPreferences {
  let nextRecent = base.recent_note_ids;
  const nextEnabled = patch.recent_enabled ?? base.recent_enabled;
  if (patch.clear_recent) {
    nextRecent = [];
  } else if (patch.visit_note_id && nextEnabled) {
    nextRecent = [
      patch.visit_note_id,
      ...base.recent_note_ids.filter((id) => id !== patch.visit_note_id),
    ].slice(0, MAX_RECENT_NOTES);
  }
  return {
    rev: base.rev,
    updated_at: base.updated_at,
    pinned_note_ids: patch.pinned_note_ids ? [...patch.pinned_note_ids] : [...base.pinned_note_ids],
    recent_note_ids: nextEnabled ? nextRecent : [],
    recent_enabled: nextEnabled,
    section_order: patch.section_order ? [...patch.section_order] : [...base.section_order],
    section_collapsed: patch.section_collapsed
      ? [...patch.section_collapsed]
      : [...base.section_collapsed],
    section_hidden: patch.section_hidden ? [...patch.section_hidden] : [...base.section_hidden],
    landing_note_id:
      "landing_note_id" in patch ? (patch.landing_note_id ?? null) : base.landing_note_id,
  };
}

export function moveSection(
  order: readonly SectionId[],
  id: SectionId,
  delta: -1 | 1,
): SectionId[] {
  const idx = order.indexOf(id);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= order.length) return [...order];
  const next = [...order];
  const [item] = next.splice(idx, 1);
  next.splice(target, 0, item);
  return next;
}

export function toggleSectionFlag(list: readonly SectionId[], id: SectionId): SectionId[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}
