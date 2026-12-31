import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  Collection,
  CollectionSummarySelection,
  CollectionView,
  CollectionsPort,
  FilterClause,
  SortSpec,
} from "../../contracts/collections";
import {
  clampColumnWidth,
  cloneView,
  freshViewId,
  isViewType,
  materializeViews,
  sanitizeViewForProperties,
} from "../../domain/collection-views";
import { translateCollectionError } from "../properties/use-catalog-draft";
import { viewSummarySpecs, withSummaryOp } from "./collection-summary-format";

function cloneViewWithSummaries(
  view: CollectionView,
  properties: Collection["properties"],
): CollectionView {
  return { ...cloneView(view), summaries: viewSummarySpecs(view, properties) };
}

function sanitizeViewWithSummaries(
  view: CollectionView,
  properties: Collection["properties"],
): CollectionView {
  return {
    ...sanitizeViewForProperties(view, properties),
    summaries: viewSummarySpecs(view, properties),
  };
}

function summariesMatch(
  raw: CollectionView["summaries"],
  normalized: CollectionView["summaries"],
): boolean {
  const current = Array.isArray(raw) ? raw : [];
  const next = normalized ?? [];
  return (
    current.length === next.length &&
    current.every(
      (item, index) =>
        item && item.property_id === next[index]?.property_id && item.op === next[index]?.op,
    )
  );
}

export function useViewDraft({
  collection,
  collectionsClient,
  canEdit,
  initialViewId,
  lang,
  onCollectionUpdated,
  onAccessError,
  onSaved,
}: {
  collection: Collection;
  collectionsClient: CollectionsPort;
  canEdit: boolean;
  initialViewId?: string | null;
  lang: "ko" | "en";
  onCollectionUpdated: (collection: Collection) => void;
  onAccessError: (error: unknown, message: string) => void;
  onSaved?: (collection: Collection) => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [views, setViews] = useState<CollectionView[]>(() =>
    collection.views.map((view) => cloneViewWithSummaries(view, collection.properties)),
  );
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const [activeViewId, setActiveViewId] = useState<string>(() => {
    if (initialViewId && collection.views.some((v) => v.id === initialViewId)) return initialViewId;
    if (
      collection.default_view_id &&
      collection.views.some((v) => v.id === collection.default_view_id)
    ) {
      return collection.default_view_id;
    }
    return collection.views[0]?.id ?? "";
  });
  const activeIdRef = useRef(activeViewId);
  activeIdRef.current = activeViewId;
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const baseRevRef = useRef<{ rev: number; content_rev: number } | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [savingView, setSavingView] = useState(false);
  const collectionRef = useRef(collection);
  collectionRef.current = collection;
  const lastCollectionKeyRef = useRef("");

  useEffect(() => {
    if (dirtyRef.current) return;
    const key = `${collection.id}:${collection.rev}:${collection.content_rev}:${JSON.stringify(collection.views)}:${collection.default_view_id}`;
    if (lastCollectionKeyRef.current === key) return;
    lastCollectionKeyRef.current = key;
    setViews(collection.views.map((view) => cloneViewWithSummaries(view, collection.properties)));
    setActiveViewId((prev) => {
      if (collection.views.some((v) => v.id === prev)) return prev;
      if (initialViewId && collection.views.some((v) => v.id === initialViewId))
        return initialViewId;
      if (
        collection.default_view_id &&
        collection.views.some((v) => v.id === collection.default_view_id)
      ) {
        return collection.default_view_id;
      }
      return collection.views[0]?.id ?? "";
    });
  }, [
    collection.id,
    collection.rev,
    collection.content_rev,
    collection.views,
    collection.default_view_id,
    initialViewId,
  ]);

  useEffect(() => {
    const properties = collection.properties;
    setViews((prev) => {
      let changed = false;
      const next = prev.map((view) => {
        const summaries = viewSummarySpecs(view, properties);
        if (summariesMatch(view.summaries, summaries)) return view;
        changed = true;
        return { ...view, summaries };
      });
      return changed ? next : prev;
    });
  }, [collection.properties]);

  const activeView = useMemo(
    () => views.find((v) => v.id === activeViewId) ?? views[0] ?? null,
    [views, activeViewId],
  );

  function markDirty() {
    if (!baseRevRef.current) {
      baseRevRef.current = {
        rev: collectionRef.current.rev,
        content_rev: collectionRef.current.content_rev,
      };
    }
    setDirty(true);
    setViewError(null);
  }

  function updateActiveView(updater: (view: CollectionView) => CollectionView) {
    if (!activeView) return;
    setViews((prev) => prev.map((view) => (view.id === activeView.id ? updater(view) : view)));
    markDirty();
  }

  function sanitizeAll(source: CollectionView[]): CollectionView[] {
    return source.map((view) => sanitizeViewWithSummaries(view, collectionRef.current.properties));
  }

  async function persistViews(
    nextViews: CollectionView[],
    nextDefaultId: string | null,
    activeAfter?: string | null,
  ): Promise<{ ok: boolean; idMap: Record<string, string>; views?: CollectionView[] }> {
    const clean = sanitizeAll(nextViews);
    if (clean.some((v) => v.kind === "calendar" && !v.date_property_id)) {
      setViewError(tRef.current("collections.calendarNeedsDate"));
      return { ok: false, idMap: {} };
    }
    const materialized = materializeViews(clean, nextDefaultId);
    const sourceById = new Map(clean.map((view) => [view.id, view]));
    const originalIdByMaterializedId = new Map(
      Object.entries(materialized.idMap).map(([originalId, mappedId]) => [mappedId, originalId]),
    );
    const persistedViews = materialized.views.map((view) => {
      const source = sourceById.get(originalIdByMaterializedId.get(view.id) ?? view.id);
      return {
        ...view,
        summaries: source ? viewSummarySpecs(source, collectionRef.current.properties) : [],
      };
    });
    let defaultId = materialized.defaultViewId;
    if (!defaultId || !materialized.views.some((v) => v.id === defaultId)) {
      defaultId =
        materialized.views.find((v) => isViewType(v.kind))?.id ?? materialized.views[0]?.id ?? null;
    }
    if (materialized.views.length === 0) {
      setViewError(tRef.current("collections.viewNameRequired"));
      return { ok: false, idMap: materialized.idMap };
    }
    const base = baseRevRef.current ?? {
      rev: collectionRef.current.rev,
      content_rev: collectionRef.current.content_rev,
    };
    setSavingView(true);
    setViewError(null);
    try {
      const updated = await collectionsClient.update(collectionRef.current.id, {
        expected_collection_rev: base.rev,
        expected_content_rev: base.content_rev,
        views: persistedViews,
        default_view_id: defaultId,
        lang,
      });
      baseRevRef.current = null;
      setDirty(false);
      setViews(updated.views.map((view) => cloneViewWithSummaries(view, collection.properties)));
      const wantedActive = activeAfter ?? activeIdRef.current;
      const mapped = materialized.idMap[wantedActive] ?? wantedActive;
      const fallbackActive = updated.views.some((v) => v.id === mapped)
        ? mapped
        : (updated.default_view_id ?? updated.views[0]?.id ?? "");
      setActiveViewId(fallbackActive);
      onCollectionUpdated(updated);
      onSaved?.(updated);
      return { ok: true, idMap: materialized.idMap, views: updated.views };
    } catch (error) {
      const message = translateCollectionError(error, (key) => tRef.current(key as never));
      onAccessError(error, message);
      setViewError(message);
      return { ok: false, idMap: materialized.idMap };
    } finally {
      setSavingView(false);
    }
  }

  async function saveView(): Promise<boolean> {
    if (!canEdit) return false;
    const res = await persistViews(
      viewsRef.current,
      collectionRef.current.default_view_id ?? activeIdRef.current,
      activeIdRef.current,
    );
    return res.ok;
  }

  function resetView() {
    baseRevRef.current = null;
    setDirty(false);
    setViewError(null);
    setViews(
      collectionRef.current.views.map((view) =>
        cloneViewWithSummaries(view, collectionRef.current.properties),
      ),
    );
    setActiveViewId((prev) =>
      collectionRef.current.views.some((v) => v.id === prev)
        ? prev
        : (collectionRef.current.default_view_id ?? collectionRef.current.views[0]?.id ?? ""),
    );
  }

  async function addView(view: CollectionView): Promise<boolean> {
    const existing = new Set(viewsRef.current.map((v) => v.id));
    const id = existing.has(view.id) ? freshViewId(view.kind, existing) : view.id;
    const created = { ...view, id };
    const res = await persistViews(
      [...viewsRef.current, created],
      collectionRef.current.default_view_id ?? activeIdRef.current,
      id,
    );
    if (res.ok) {
      setActiveViewId(id);
      return true;
    }
    return false;
  }

  async function duplicateView(viewId: string): Promise<CollectionView | null> {
    const source = viewsRef.current.find((v) => v.id === viewId);
    if (!source) return null;
    const existing = new Set(viewsRef.current.map((v) => v.id));
    const id = freshViewId(source.kind, existing);
    const copy: CollectionView = {
      ...cloneViewWithSummaries(source, collectionRef.current.properties),
      id,
      name: `${source.name} ${tRef.current("collections.copySuffix")}`,
    };
    const res = await persistViews(
      [...viewsRef.current, copy],
      collectionRef.current.default_view_id ?? activeIdRef.current,
      id,
    );
    if (res.ok) {
      setActiveViewId(id);
      return copy;
    }
    return null;
  }

  async function renameView(viewId: string, name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed) {
      setViewError(tRef.current("collections.viewNameRequired"));
      return false;
    }
    const next = viewsRef.current.map((v) => (v.id === viewId ? { ...v, name: trimmed } : v));
    const res = await persistViews(
      next,
      collectionRef.current.default_view_id ?? activeIdRef.current,
      viewId,
    );
    return res.ok;
  }

  async function deleteView(viewId: string): Promise<boolean> {
    if (viewsRef.current.length <= 1) return false;
    const remaining = viewsRef.current.filter((v) => v.id !== viewId);
    const nextDefault =
      collectionRef.current.default_view_id === viewId
        ? (remaining[0]?.id ?? null)
        : collectionRef.current.default_view_id;
    const fallbackActive = remaining[0]?.id ?? null;
    const res = await persistViews(remaining, nextDefault, fallbackActive);
    if (res.ok) {
      setActiveViewId(fallbackActive ?? "");
      return true;
    }
    return false;
  }

  async function setDefaultView(viewId: string): Promise<boolean> {
    const res = await persistViews(viewsRef.current, viewId, activeIdRef.current);
    return res.ok;
  }

  /* Local draft mutators (filters, sorts, grouping, visibility, widths) */
  function addFilterClause() {
    updateActiveView((view) =>
      view.filters.length >= 12
        ? view
        : {
            ...view,
            filters: [
              ...view.filters,
              { field: { kind: "builtin", name: "title" }, op: "contains", value: "" },
            ],
          },
    );
  }
  function changeFilterClause(index: number, next: FilterClause) {
    updateActiveView((view) => ({
      ...view,
      filters: view.filters.map((clause, i) => (i === index ? next : clause)),
    }));
  }
  function removeFilterClause(index: number) {
    updateActiveView((view) => ({
      ...view,
      filters: view.filters.filter((_, i) => i !== index),
    }));
  }
  function setFilterMatch(match: "and" | "or") {
    updateActiveView((view) => ({ ...view, filter_match: match }));
  }
  function clearFilters() {
    updateActiveView((view) => ({ ...view, filters: [], filter_match: "and" }));
  }
  function addSort() {
    updateActiveView((view) =>
      view.sorts.length >= 3
        ? view
        : {
            ...view,
            sorts: [
              ...view.sorts,
              { field: { kind: "builtin", name: "position" }, direction: "asc" },
            ],
          },
    );
  }
  function changeSort(index: number, next: SortSpec) {
    updateActiveView((view) => ({
      ...view,
      sorts: view.sorts.map((sort, i) => (i === index ? next : sort)),
    }));
  }
  function moveSort(index: number, delta: -1 | 1) {
    updateActiveView((view) => {
      const target = index + delta;
      if (target < 0 || target >= view.sorts.length) return view;
      const sorts = [...view.sorts];
      const [item] = sorts.splice(index, 1);
      sorts.splice(target, 0, item);
      return { ...view, sorts };
    });
  }
  function removeSort(index: number) {
    updateActiveView((view) => ({ ...view, sorts: view.sorts.filter((_, i) => i !== index) }));
  }
  function changeGroupBy(value: string) {
    updateActiveView((view) => ({ ...view, group_by: value || null }));
  }
  function changeCalendarDateProp(value: string) {
    updateActiveView((view) => ({ ...view, date_property_id: value || null }));
  }
  function toggleVisibleProp(propId: string, visible: boolean) {
    updateActiveView((view) => ({
      ...view,
      visible_properties: visible
        ? view.visible_properties.includes(propId)
          ? view.visible_properties
          : [...view.visible_properties, propId]
        : view.visible_properties.filter((id) => id !== propId),
    }));
  }
  function reorderVisibleProp(propId: string, delta: -1 | 1) {
    updateActiveView((view) => {
      const index = view.visible_properties.indexOf(propId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= view.visible_properties.length) return view;
      const next = [...view.visible_properties];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return { ...view, visible_properties: next };
    });
  }
  function setColumnWidth(propId: string, width: number) {
    const clamped = clampColumnWidth(propId, width);
    updateActiveView((view) => ({ ...view, widths: { ...view.widths, [propId]: clamped } }));
  }
  function setPropertySummary(propId: string, op: CollectionSummarySelection) {
    updateActiveView((view) => withSummaryOp(view, propId, op));
  }

  return {
    views,
    activeViewId,
    setActiveViewId,
    activeView,
    dirty,
    savingView,
    viewError,
    setViewError,
    saveView,
    resetView,
    persistViews,
    addView,
    duplicateView,
    renameView,
    deleteView,
    setDefaultView,
    updateActiveView,
    addFilterClause,
    changeFilterClause,
    removeFilterClause,
    setFilterMatch,
    clearFilters,
    addSort,
    changeSort,
    moveSort,
    removeSort,
    changeGroupBy,
    changeCalendarDateProp,
    toggleVisibleProp,
    reorderVisibleProp,
    setColumnWidth,
    setPropertySummary,
  };
}
