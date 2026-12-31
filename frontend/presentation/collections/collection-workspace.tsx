import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tabs from "@radix-ui/react-tabs";
import { useTranslation } from "react-i18next";
import type {
  Collection,
  CollectionItem,
  CollectionView,
  CollectionViewKind,
  CollectionsPort,
  FilterClause,
  SortSpec,
} from "../../contracts/collections";
import type {
  CoverResolveEntry,
  CoverResolveEntryRequest,
  CoversPort,
} from "../../contracts/covers";
import type { CollectionField, PropertiesPort } from "../../contracts/properties";
import {
  clauseIsComplete,
  freshViewId,
  sortFieldExists,
  viewKindLabel,
} from "../../domain/collection-views";
import {
  isValidDateString,
  ownValue,
  parseDateParts,
  todayLocalDate,
} from "../../domain/property-values";
import { subscribeWorkspaceSync } from "../../adapters/web/workspace-sync";
import { coverRequestGuard, resolveCoverEntries } from "../../application/cover-requests";
import { isCoverHandle } from "../../domain/cover";
import { CoverPicker, type CoverApplyResult } from "../cover-picker";
import { Icon } from "../icon";
import { IconPickerMenu } from "../page-cover";
import {
  CollectionAccessErrorContext,
  isCollectionAccessDenied,
  translateCollectionError,
} from "../properties/use-catalog-draft";
import { PropertyManagerDialog } from "../properties/property-manager";
import { ActiveFilters } from "./active-filters";
import { CollectionHeader } from "./collection-header";
import { ItemPeek } from "./item-peek";
import { LinkDocumentsDialog } from "./link-documents";
import { useCollectionQuery } from "./use-collection-query";
import { useItemEdits, type ItemPreconditions } from "./use-item-edits";
import { useViewDraft } from "./use-view-draft";
import { ViewTabs } from "./view-tabs";
import { ViewTools } from "./view-tools";
import { CollectionSummarySheet } from "./collection-summary-controls";
import { viewSummarySpecs } from "./collection-summary-format";
import { BoardView } from "./views/board-view";
import { CalendarView } from "./views/calendar-view";
import { GalleryView } from "./views/gallery-view";
import { ListView } from "./views/list-view";
import { TableView } from "./views/table-view";

type ConfirmState =
  | { kind: "deleteCollection" }
  | { kind: "deleteItem"; item: CollectionItem }
  | { kind: "deleteView"; view: CollectionView };

type ViewDialogState =
  | { mode: "newCalendar"; name: string; datePropertyId: string }
  | { mode: "rename"; viewId: string; name: string };

function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  error,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  error?: string | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content className="radix-content dlg col-confirm-dlg">
          <Dialog.Title className="col-confirm-title">{title}</Dialog.Title>
          <Dialog.Description className="col-confirm-body">{body}</Dialog.Description>
          {error && (
            <div className="col-inline-error" role="alert">
              {error}
            </div>
          )}
          <div className="col-confirm-actions">
            <button type="button" className="btn line" onClick={onCancel} disabled={busy}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn danger"
              onClick={onConfirm}
              disabled={busy}
              data-confirm-action="true"
            >
              {confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function CollectionWorkspace({
  collectionsClient,
  propertiesClient,
  coversClient,
  collection,
  workspaceId,
  clearEpoch,
  canEdit,
  lang,
  initialViewId = null,
  initialQuery = "",
  onCollectionUpdated,
  onCollectionRevisions,
  onReloadCollection,
  onDeleteCollection,
  onOpenDocumentNote,
  onRefreshNotes,
  onNotify,
}: {
  collectionsClient: CollectionsPort;
  propertiesClient: PropertiesPort;
  coversClient: CoversPort;
  collection: Collection;
  workspaceId: string;
  clearEpoch: number;
  canEdit: boolean;
  lang: "ko" | "en";
  initialViewId?: string | null;
  initialQuery?: string;
  onCollectionUpdated: (collection: Collection) => void;
  onCollectionRevisions: (rev: number, contentRev: number) => void;
  onReloadCollection: () => Promise<Collection | null>;
  onDeleteCollection: (
    collection: Collection,
    expected: { collection_rev: number; content_rev: number },
  ) => Promise<void>;
  onOpenDocumentNote: (noteId: string) => Promise<void> | void;
  onRefreshNotes: (origin?: { workspaceId: string; clearEpoch: number }) => Promise<void>;
  onNotify: (message: string) => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const properties = collection.properties;
  const propMap = useMemo(() => new Map(properties.map((p) => [p.id, p])), [properties]);
  const summaryTriggerRef = useRef<HTMLButtonElement>(null);
  const invalidateQueryRef = useRef<(message?: string, discardRows?: boolean) => void>(() => {});
  const invalidateLinkCandidatesRef = useRef<() => void>(() => {});
  const [queryNonce, setQueryNonce] = useState(0);
  const [queryPaused, setQueryPaused] = useState(false);
  const refreshGeneration = useRef(0);
  const reloadCollectionRef = useRef(onReloadCollection);
  reloadCollectionRef.current = onReloadCollection;

  const pauseQuery = useCallback((message?: string, discardRows = false) => {
    refreshGeneration.current += 1;
    setQueryPaused(true);
    invalidateQueryRef.current(message, discardRows);
  }, []);

  const onAccessError = useCallback(
    (error: unknown, message: string) => {
      if (isCollectionAccessDenied(error)) pauseQuery(message, true);
    },
    [pauseQuery],
  );

  const reloadCollection = useCallback(
    async (conflict?: string) => {
      pauseQuery(conflict);
      const generation = refreshGeneration.current;
      try {
        const fresh = await reloadCollectionRef.current();
        if (!fresh || generation !== refreshGeneration.current) return null;
        // Avoid a retry loop when a conflicting query still has the same tokens.
        if (
          !conflict ||
          fresh.rev !== collection.rev ||
          fresh.content_rev !== collection.content_rev
        ) {
          setQueryPaused(false);
          setQueryNonce((n) => n + 1);
        }
        return fresh;
      } catch (error) {
        if (generation === refreshGeneration.current) {
          pauseQuery(
            translateCollectionError(error, (key) => tRef.current(key as never)),
            isCollectionAccessDenied(error),
          );
        }
        throw error;
      }
    },
    [pauseQuery, collection.rev, collection.content_rev],
  );

  const refresh = useCallback(() => reloadCollection().catch(() => null), [reloadCollection]);

  const edits = useItemEdits({
    collectionsClient,
    workspaceId,
    clearEpoch,
    collection,
    canEdit,
    onCollectionUpdated,
    onCollectionRevisions,
    onReloadCollection: reloadCollection,
    onRefreshNotes,
    onNotify,
    onAccessError,
  });

  const viewDraft = useViewDraft({
    collection,
    collectionsClient,
    canEdit,
    initialViewId,
    onAccessError,
    lang,
    onCollectionUpdated,
  });
  const { activeView, activeViewId, views } = viewDraft;
  const activeKind: CollectionViewKind =
    activeView?.kind ?? collection.default_view_kind ?? "table";
  const filterMatch: "and" | "or" = activeView?.filter_match === "or" ? "or" : "and";

  const [searchInput, setSearchInput] = useState(initialQuery);
  const [searchQ, setSearchQ] = useState(initialQuery.trim());
  const [searchComposing, setSearchComposing] = useState(false);
  const [page, setPage] = useState(1);
  const [undatedPage, setUndatedPage] = useState(1);
  const [calYear, setCalYear] = useState(() => parseDateParts(todayLocalDate())?.year ?? 2026);
  const [calMonth, setCalMonth] = useState(() => parseDateParts(todayLocalDate())?.month ?? 1);
  const [peekItemId, setPeekItemId] = useState<string | null>(null);
  const [linkDocsOpen, setLinkDocsOpen] = useState(false);
  const [propManagerOpen, setPropManagerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDescription, setSettingsDescription] = useState(collection.description);
  const [settingsIcon, setSettingsIcon] = useState(collection.icon);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [viewDialog, setViewDialog] = useState<ViewDialogState | null>(null);
  const [viewDialogError, setViewDialogError] = useState<string | null>(null);
  const [headerMessage, setHeaderMessage] = useState<string | undefined>(undefined);
  const [toolPanelOpen, setToolPanelOpen] = useState(false);
  const [summarySheetOpen, setSummarySheetOpen] = useState(false);
  const [createdHidden, setCreatedHidden] = useState<{ id: string; title: string } | null>(null);
  const [resolvedCovers, setResolvedCovers] = useState<Map<string, CoverResolveEntry>>(
    () => new Map(),
  );
  const [coverPicker, setCoverPicker] = useState<{
    itemId: string;
    origin: ItemPreconditions;
  } | null>(null);
  const coverResolveGuardRef = useRef<ReturnType<typeof coverRequestGuard> | null>(null);
  if (!coverResolveGuardRef.current) coverResolveGuardRef.current = coverRequestGuard();

  useEffect(() => {
    setSearchInput(initialQuery);
    setSearchQ(initialQuery.trim());
  }, [initialQuery]);

  useEffect(() => {
    if (searchComposing) return;
    const handle = window.setTimeout(() => {
      setSearchQ(searchInput.trim());
      setPage(1);
      setUndatedPage(1);
    }, 200);
    return () => window.clearTimeout(handle);
  }, [searchInput, searchComposing]);

  useEffect(() => {
    if (!settingsOpen) return;
    setSettingsDescription(collection.description);
    setSettingsIcon(collection.icon);
    setSettingsError(null);
  }, [settingsOpen, collection.description, collection.icon]);

  const boardCandidates = useMemo(
    () => properties.filter((p) => p.type === "select" || p.type === "checkbox"),
    [properties],
  );
  const boardGroupProp = useMemo(() => {
    if (activeKind !== "board") return null;
    return (
      boardCandidates.find((p) => p.id === activeView?.group_by) ??
      boardCandidates.find((p) => p.type === "select") ??
      boardCandidates.find((p) => p.type === "checkbox") ??
      null
    );
  }, [activeKind, activeView?.group_by, boardCandidates]);
  const summaryGroupProp = useMemo(() => {
    if (activeKind === "board") return boardGroupProp;
    if (!activeView?.group_by) return null;
    return boardCandidates.find((p) => p.id === activeView.group_by) ?? null;
  }, [activeKind, activeView?.group_by, boardGroupProp, boardCandidates]);
  const summarySpecs = useMemo(
    () => viewSummarySpecs(activeView, properties),
    [activeView, properties],
  );
  const queryGroupBy =
    activeKind === "board" ? (boardGroupProp?.id ?? null) : (summaryGroupProp?.id ?? null);
  const calendarDateProp = useMemo(() => {
    if (activeKind !== "calendar") return null;
    return (
      properties.find((p) => p.id === activeView?.date_property_id && p.type === "date") ??
      properties.find((p) => p.type === "date") ??
      null
    );
  }, [activeKind, activeView?.date_property_id, properties]);

  const completeFilters = useMemo(
    () => (activeView?.filters ?? []).filter((clause) => clauseIsComplete(clause, propMap)),
    [activeView?.filters, propMap],
  );
  const existingSorts = useMemo(
    () => (activeView?.sorts ?? []).filter((sort) => sortFieldExists(sort.field, propMap)),
    [activeView?.sorts, propMap],
  );

  const filterResetKey = JSON.stringify({ filters: activeView?.filters ?? [], filterMatch });
  useEffect(() => {
    setPage(1);
    setUndatedPage(1);
  }, [activeViewId, searchQ, activeView?.date_property_id, filterResetKey]);

  const queryConfig = useMemo(
    () => ({
      viewId: activeView?.id ?? null,
      kind: activeKind,
      filters: completeFilters,
      filterMatch,
      sorts: existingSorts,
      groupBy: queryGroupBy,
      summaries: summarySpecs,
      datePropertyId: activeKind === "calendar" ? (calendarDateProp?.id ?? null) : null,
      page,
      undatedPage,
      searchQ,
      lang,
      calYear,
      calMonth,
      nonce: queryNonce,
    }),
    [
      activeView?.id,
      activeKind,
      completeFilters,
      filterMatch,
      existingSorts,
      queryGroupBy,
      summarySpecs,
      calendarDateProp?.id,
      page,
      undatedPage,
      searchQ,
      lang,
      calYear,
      calMonth,
      queryNonce,
    ],
  );

  const onQueryItems = useCallback(
    (items: CollectionItem[], undated: boolean) => {
      for (const item of items) edits.mergeItemSnapshot(item);
      if (!undated) {
        // keep ack chains in step with displayed snapshots
        for (const item of items) edits.pruneItemAckChain(item.id, null);
      }
    },
    [edits],
  );
  const onQueryConflict = useCallback(
    (message: string) => {
      setHeaderMessage(message);
      void reloadCollection(message).catch(() => null);
    },
    [reloadCollection],
  );
  const query = useCollectionQuery({
    collectionsClient,
    collection,
    config: queryConfig,
    paused: queryPaused,
    onAccessError,
    onItems: onQueryItems,
    onCollectionSnapshot: (snapshot) => onCollectionUpdated(snapshot),
    onConflict: onQueryConflict,
    onApplied: (res) => edits.applyQuerySnapshot(res),
  });
  invalidateQueryRef.current = (message, discardRows) => {
    query.invalidateQuery(message, discardRows);
    if (!discardRows) return;
    invalidateLinkCandidatesRef.current();
    edits.clearItemSnapshots();
    setPeekItemId(null);
    setCoverPicker(null);
    setCreatedHidden(null);
    setConfirm((current) => (current?.kind === "deleteItem" ? null : current));
  };

  useEffect(() => {
    const revalidate = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    const unsubscribe = subscribeWorkspaceSync((msg) => {
      if (msg.sender === edits.senderRef.current) return;
      if (msg.workspaceId !== workspaceId) return;
      revalidate();
    });
    window.addEventListener("focus", revalidate);
    window.addEventListener("online", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("online", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, collection.id, refresh]);

  const queryResult = query.queryResult;
  const displayedSummaries = searchInput.trim() === searchQ ? query.summaries : null;
  const resultItems = queryResult?.items ?? [];
  const hasCriteria = searchQ.length > 0 || (activeView?.filters.length ?? 0) > 0;
  const canManualReorder =
    canEdit &&
    activeKind !== "calendar" &&
    !searchQ &&
    (activeView?.filters.length ?? 0) === 0 &&
    (activeView?.sorts.length ?? 0) === 0;

  // Overlay optimistic accepted values and newer local snapshots over query rows.
  const liveItems = useMemo(() => {
    const overlay = (item: CollectionItem): CollectionItem => {
      const latest = edits.latestRef.current.items.get(item.id);
      let next =
        latest && latest.rev > item.rev
          ? latest
          : latest && latest.rev === item.rev && latest.updated !== item.updated
            ? latest
            : item;
      if (edits.acknowledgedCells.size === 0) return next;
      let values: Record<string, unknown> | null = null;
      for (const prop of properties) {
        const ack = edits.acknowledgedCells.get(`${next.id}:${prop.id}`);
        if (!ack || ack.rev <= next.rev) continue;
        if (!values) values = { ...next.values };
        values[prop.id] = ack.value;
      }
      if (values) next = { ...next, values };
      return next;
    };
    return resultItems.map(overlay);
  }, [resultItems, edits.acknowledgedCells, edits.latestRef, properties]);
  const liveUndated = useMemo(
    () => query.undatedItems.map((item) => edits.latestRef.current.items.get(item.id) ?? item),
    [query.undatedItems, edits.latestRef],
  );
  const peekItem = useMemo(() => {
    if (!peekItemId) return null;
    return (
      liveItems.find((item) => item.id === peekItemId) ??
      liveUndated.find((item) => item.id === peekItemId) ??
      edits.latestRef.current.items.get(peekItemId) ??
      null
    );
  }, [peekItemId, liveItems, liveUndated, edits.latestRef]);

  const coverPickerItem = useMemo(() => {
    if (!coverPicker) return null;
    return (
      liveItems.find((item) => item.id === coverPicker.itemId) ??
      liveUndated.find((item) => item.id === coverPicker.itemId) ??
      edits.latestRef.current.items.get(coverPicker.itemId) ??
      null
    );
  }, [coverPicker, liveItems, liveUndated, edits.latestRef]);

  const coverResolveKey = useMemo(() => {
    const entries: CoverResolveEntryRequest[] = [];
    const seen = new Set<string>();
    for (const item of liveItems) {
      if (!isCoverHandle(item.cover)) continue;
      const key = `${item.id}|${item.cover}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        target: { kind: "item", collection_id: collection.id, id: item.id },
        cover: item.cover,
      });
    }
    if (peekItem && isCoverHandle(peekItem.cover)) {
      const key = `${peekItem.id}|${peekItem.cover}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({
          target: { kind: "item", collection_id: collection.id, id: peekItem.id },
          cover: peekItem.cover,
        });
      }
    }
    return JSON.stringify(entries);
  }, [liveItems, peekItem, collection.id]);

  useEffect(() => {
    const guard = coverResolveGuardRef.current!;
    const entries = JSON.parse(coverResolveKey) as CoverResolveEntryRequest[];
    if (!entries.length) {
      guard.cancel();
      setResolvedCovers(new Map());
      return;
    }
    const { signal, isCurrent } = guard.start();
    void resolveCoverEntries(coversClient, entries, signal, isCurrent)
      .then((resolved) => {
        if (!isCurrent()) return;
        const next = new Map<string, CoverResolveEntry>();
        for (const entry of resolved) {
          if (entry.target.kind === "item") next.set(entry.target.id, entry);
        }
        setResolvedCovers(next);
      })
      .catch(() => {});
    return () => guard.cancel();
  }, [coverResolveKey, coversClient, workspaceId, clearEpoch]);

  useEffect(() => {
    if (peekItemId && query.queryState === "ready" && !peekItem) {
      // Item removed or filtered out after a destructive action: keep peek only if still known.
      if (!edits.latestRef.current.items.has(peekItemId)) setPeekItemId(null);
    }
  }, [peekItemId, peekItem, query.queryState, edits.latestRef]);

  const visibleFields = useMemo(() => {
    if (!activeView) return properties;
    const visible = new Set(activeView.visible_properties ?? []);
    return properties.filter((p) => visible.has(p.id));
  }, [activeView, properties]);

  const peekFields = useMemo(() => {
    const ids = new Set(visibleFields.map((f) => f.id));
    return [...visibleFields, ...properties.filter((f) => !ids.has(f.id))];
  }, [visibleFields, properties]);

  const dateProperties = useMemo(() => properties.filter((p) => p.type === "date"), [properties]);

  const itemCount = queryResult?.item_count ?? collection.item_count;
  const matchedCount = queryResult?.matched_count ?? resultItems.length;
  const filteredCount = queryResult && hasCriteria ? matchedCount : undefined;
  const isBoardWithLanes = activeKind === "board" && Boolean(boardGroupProp);
  const showLoading = query.queryState === "loading" && !queryResult;
  const showError = query.queryState === "error" && !queryResult;
  const ready =
    query.queryState === "ready" || (query.queryState === "loading" && queryResult !== null);
  const showEmpty =
    ready && matchedCount === 0 && itemCount === 0 && !hasCriteria && !isBoardWithLanes;
  const showNoMatch =
    ready &&
    matchedCount === 0 &&
    (itemCount > 0 || hasCriteria) &&
    !isBoardWithLanes &&
    activeKind !== "calendar";
  const hiddenByFilters =
    hasCriteria && createdHidden && !liveItems.some((i) => i.id === createdHidden.id);

  useEffect(() => {
    if (!createdHidden) return;
    if (liveItems.some((item) => item.id === createdHidden.id)) setCreatedHidden(null);
  }, [createdHidden, liveItems]);

  /* --------------------------------- Actions -------------------------------- */

  async function createDocument() {
    const res = await edits.createItem({}, undefined, { createDocument: true });
    if (res.ok && res.item) {
      if (hasCriteria) setCreatedHidden({ id: res.item.id, title: res.item.title });
      setQueryNonce((n) => n + 1);
      setHeaderMessage(undefined);
    } else if (!res.ok && res.message) {
      onNotify(res.message);
    }
  }

  async function createStandalone() {
    const res = await edits.createItem({}, undefined, { createDocument: false });
    if (res.ok && res.item) {
      if (hasCriteria) setCreatedHidden({ id: res.item.id, title: res.item.title });
      setQueryNonce((n) => n + 1);
    } else if (!res.ok && res.message) {
      onNotify(res.message);
    }
  }

  async function quickAdd(values: Record<string, unknown>, title: string) {
    const res = await edits.createItem(values, title, { createDocument: true });
    if (res.ok) setQueryNonce((n) => n + 1);
    return res;
  }

  async function saveTitle(name: string): Promise<boolean> {
    setHeaderMessage(undefined);
    try {
      const updated = await collectionsClient.update(collection.id, {
        expected_collection_rev: collection.rev,
        expected_content_rev: collection.content_rev,
        name,
        lang,
      });
      onCollectionUpdated(updated);
      return true;
    } catch (err) {
      const message = translateCollectionError(err, (key) => t(key as never));
      onAccessError(err, message);
      setHeaderMessage(message);
      onNotify(message);
      if (
        err &&
        typeof err === "object" &&
        "status" in err &&
        Number((err as { status?: unknown }).status) === 409
      ) {
        void refresh();
      }
      return false;
    }
  }

  async function saveSettings() {
    if (settingsBusy) return;
    setSettingsBusy(true);
    setSettingsError(null);
    try {
      const updated = await collectionsClient.update(collection.id, {
        expected_collection_rev: collection.rev,
        expected_content_rev: collection.content_rev,
        description: settingsDescription.trim(),
        icon: settingsIcon,
        lang,
      });
      onCollectionUpdated(updated);
      setSettingsOpen(false);
      onNotify(t("collections.savedToast"));
    } catch (err) {
      const message = translateCollectionError(err, (key) => t(key as never));
      onAccessError(err, message);
      setSettingsError(message);
    } finally {
      setSettingsBusy(false);
    }
  }

  async function duplicateItem(item: CollectionItem, createDocument: boolean) {
    const res = await edits.duplicateItem(item, createDocument);
    if (!res.ok && res.message) onNotify(res.message);
  }

  async function moveDirection(item: CollectionItem, direction: "up" | "down") {
    if (!canManualReorder) return;
    const rows = liveItems;
    const index = rows.findIndex((r) => r.id === item.id);
    if (index < 0) return;
    let before: string | null;
    if (direction === "up") {
      if (index <= 0) return;
      before = rows[index - 1].id;
    } else {
      if (index === rows.length - 1 && !queryResult?.has_more) return;
      const localAnchor = rows[index + 2]?.id;
      if (localAnchor) {
        before = localAnchor;
      } else if (queryResult?.has_more) {
        const pageSize = queryResult.page_size || 50;
        const targetPage = (page - 1) * pageSize + rows.length + 2;
        try {
          const anchorRes = await collectionsClient.query(collection.id, {
            page: targetPage,
            limit: 1,
            lang,
          });
          before = anchorRes.items[0]?.id ?? null;
        } catch (err) {
          const message = translateCollectionError(err, (key) => t(key as never));
          onAccessError(err, message);
          onNotify(message);
          return;
        }
      } else {
        before = null;
      }
    }
    const res = await edits.moveItem(item, before);
    if (!res.ok && res.message) onNotify(res.message);
  }

  async function moveCardToLane(item: CollectionItem, key: string | boolean | null) {
    if (!boardGroupProp) return;
    const displayed = liveItems.find((r) => r.id === item.id) ?? item;
    const raw = ownValue(displayed.values, boardGroupProp.id);
    const same =
      boardGroupProp.type === "checkbox"
        ? key === null
          ? typeof raw !== "boolean"
          : raw === key
        : key === null
          ? raw === undefined || raw === null || raw === ""
          : raw === key;
    if (same) return;
    const origin = edits.captureOriginPreconditions(displayed.id, displayed.rev, displayed);
    const res = await edits.updateCell(displayed, boardGroupProp.id, key, origin);
    if (!res.ok && res.message) onNotify(res.message);
  }

  async function moveItemDate(item: CollectionItem, date: string) {
    if (!calendarDateProp || !isValidDateString(date)) return;
    const displayed = liveItems.find((r) => r.id === item.id) ?? item;
    if (ownValue(displayed.values, calendarDateProp.id) === date) return;
    const origin = edits.captureOriginPreconditions(displayed.id, displayed.rev, displayed);
    const res = await edits.updateCell(displayed, calendarDateProp.id, date, origin);
    if (!res.ok && res.message) onNotify(res.message);
  }

  async function openDocumentNote(item: CollectionItem) {
    if (!item.note_id) return;
    setPeekItemId(null);
    await onOpenDocumentNote(item.note_id);
  }

  async function promoteItem(item: CollectionItem) {
    const res = await edits.openDocument(item);
    if (res.ok && res.noteId) {
      setPeekItemId(null);
      await onOpenDocumentNote(res.noteId);
    } else if (res.message) {
      onNotify(res.message);
    }
  }

  function askDeleteItem(item: CollectionItem) {
    setConfirmError(null);
    setConfirm({ kind: "deleteItem", item });
  }

  async function confirmAction() {
    if (!confirm) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (confirm.kind === "deleteCollection") {
        await onDeleteCollection(collection, {
          collection_rev: collection.rev,
          content_rev: collection.content_rev,
        });
        setConfirm(null);
      } else if (confirm.kind === "deleteItem") {
        const res = await edits.deleteItem(confirm.item.id);
        if (res.ok) {
          if (peekItemId === confirm.item.id) setPeekItemId(null);
          setConfirm(null);
        } else {
          setConfirmError(res.message ?? t("errors.requestFailed"));
        }
      } else if (confirm.kind === "deleteView") {
        const view = confirm.view;
        if (activeViewId === view.id) {
          const remaining = views.find((v) => v.id !== view.id);
          if (remaining) viewDraft.setActiveViewId(remaining.id);
        }
        setConfirm(null);
        const ok = await viewDraft.deleteView(view.id);
        if (!ok && viewDraft.viewError) onNotify(viewDraft.viewError);
      }
    } catch (err) {
      const message = translateCollectionError(err, (key) => t(key as never));
      onAccessError(err, message);
      setConfirmError(message);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function addView(kind: CollectionViewKind) {
    if (kind === "calendar") {
      const dateId = dateProperties[0]?.id ?? "";
      setViewDialogError(null);
      setViewDialog({
        mode: "newCalendar",
        name: t("collections.newCalendarName"),
        datePropertyId: dateId,
      });
      return;
    }
    const existing = new Set(views.map((v) => v.id));
    const id = freshViewId(kind, existing);
    const newView: CollectionView = {
      id,
      name: viewKindLabel(kind, (key) => t(key as never)),
      kind,
      visible_properties: properties.map((p) => p.id),
      widths: {},
      filters: [],
      filter_match: "and",
      sorts: [],
      group_by:
        kind === "board"
          ? (properties.find((p) => p.type === "select" || p.type === "checkbox")?.id ?? null)
          : null,
      date_property_id: null,
      summaries: [],
    };
    await viewDraft.addView(newView);
  }

  async function submitViewDialog() {
    if (!viewDialog) return;
    const name = viewDialog.name.trim();
    if (!name) {
      setViewDialogError(t("collections.viewNameRequired"));
      return;
    }
    setViewDialogError(null);
    if (viewDialog.mode === "rename") {
      const ok = await viewDraft.renameView(viewDialog.viewId, name);
      if (ok) setViewDialog(null);
      else setViewDialogError(viewDraft.viewError ?? t("errors.requestFailed"));
      return;
    }
    if (!viewDialog.datePropertyId) {
      setViewDialogError(t("collections.calendarNeedsDate"));
      return;
    }
    const existing = new Set(views.map((v) => v.id));
    const ok = await viewDraft.addView({
      id: freshViewId("calendar", existing),
      name,
      kind: "calendar",
      visible_properties: properties.map((p) => p.id),
      widths: {},
      filters: [],
      filter_match: "and",
      sorts: [],
      group_by: null,
      date_property_id: viewDialog.datePropertyId,
      summaries: [],
    });
    if (ok) setViewDialog(null);
    else setViewDialogError(viewDraft.viewError ?? t("errors.requestFailed"));
  }

  function openCoverPicker(item: CollectionItem) {
    const displayed = edits.resolveItem(item.id) ?? item;
    const origin = edits.captureOriginPreconditions(displayed.id, displayed.rev, displayed);
    setCoverPicker({ itemId: displayed.id, origin });
  }

  async function applyItemCover(cover: string): Promise<CoverApplyResult> {
    if (!coverPicker || !coverPickerItem) {
      return { ok: false, message: t("collections.errors.itemNotFound") };
    }
    const res = await edits.updateAppearance(coverPickerItem, { cover }, coverPicker.origin);
    return { ok: res.ok, message: res.message };
  }

  async function removeItemCover(): Promise<CoverApplyResult> {
    if (!coverPicker || !coverPickerItem) {
      return { ok: false, message: t("collections.errors.itemNotFound") };
    }
    const res = await edits.updateAppearance(coverPickerItem, { cover: "" }, coverPicker.origin);
    return { ok: res.ok, message: res.message };
  }

  async function refreshAll() {
    setHeaderMessage(undefined);
    edits.setConflict(null);
    const fresh = await refresh();
    if (fresh && !viewDraft.dirty) viewDraft.resetView();
  }

  const items = liveItems;
  const totalPages = queryResult?.has_more || page > 1;

  return (
    <Tabs.Root
      value={activeView?.id ?? ""}
      onValueChange={(value) => {
        viewDraft.setActiveViewId(value);
        setPage(1);
      }}
      className="col-shell"
    >
      <CollectionHeader
        collection={{
          ...collection,
          item_count: itemCount,
          document_count: queryResult?.document_count ?? collection.document_count,
        }}
        canEdit={canEdit}
        saveState={{ state: headerMessage ? "rejected" : "idle", message: headerMessage }}
        onSaveTitle={saveTitle}
        onCreateDocument={() => void createDocument()}
        onLinkDocuments={() => setLinkDocsOpen(true)}
        onCreateStandalone={() => void createStandalone()}
        onEditSettings={() => setSettingsOpen(true)}
        onDelete={() => {
          setConfirmError(null);
          setConfirm({ kind: "deleteCollection" });
        }}
        matchedCount={filteredCount}
        totalCount={itemCount}
      />

      <div className="col-tabbar">
        {activeView && (
          <ViewTabs
            views={views}
            activeViewId={activeView.id}
            canEdit={canEdit}
            dirty={viewDraft.dirty}
            defaultViewId={collection.default_view_id}
            onSelect={(id) => {
              viewDraft.setActiveViewId(id);
              setPage(1);
            }}
            onRename={(view) => {
              setViewDialogError(null);
              setViewDialog({ mode: "rename", viewId: view.id, name: view.name });
            }}
            onDuplicate={(view) => {
              void viewDraft.duplicateView(view.id).then((copy) => {
                if (copy) onNotify(t("collections.viewDuplicatedToast"));
              });
            }}
            onSave={() => {
              void viewDraft.saveView().then((ok) => {
                if (ok) onNotify(t("collections.viewSavedToast"));
                else if (viewDraft.viewError) onNotify(viewDraft.viewError);
              });
            }}
            onSetDefault={(view) => {
              void viewDraft.setDefaultView(view.id).then((ok) => {
                if (ok) onNotify(t("collections.defaultViewSetToast"));
              });
            }}
            onDelete={(view) => {
              setConfirmError(null);
              setConfirm({ kind: "deleteView", view });
            }}
            onAddView={(kind) => void addView(kind)}
          />
        )}
        {activeView && (
          <ViewTools
            properties={properties}
            view={activeView}
            searchInput={searchInput}
            onSearchInput={setSearchInput}
            onFilterChange={(index, clause: FilterClause) =>
              viewDraft.changeFilterClause(index, clause)
            }
            onFilterAdd={() => viewDraft.addFilterClause()}
            onFilterRemove={(index) => viewDraft.removeFilterClause(index)}
            onFilterMatch={(match) => viewDraft.setFilterMatch(match)}
            onFilterClear={() => {
              viewDraft.clearFilters();
              setSearchInput("");
              setSearchQ("");
            }}
            onSortChange={(index, sort: SortSpec) => viewDraft.changeSort(index, sort)}
            onSortAdd={() => viewDraft.addSort()}
            onSortRemove={(index) => viewDraft.removeSort(index)}
            onSortMove={(index, delta) => viewDraft.moveSort(index, delta)}
            onGroupChange={(value) => viewDraft.changeGroupBy(value)}
            onToggleVisible={(id, visible) => viewDraft.toggleVisibleProp(id, visible)}
            onReorderVisible={(id, delta) => viewDraft.reorderVisibleProp(id, delta)}
            onManageProperties={() => setPropManagerOpen(true)}
            onOpenPanelChange={setToolPanelOpen}
            lang={lang}
            summaryCount={summarySpecs.length}
            onOpenSummaries={() => setSummarySheetOpen(true)}
            summaryTriggerRef={summaryTriggerRef}
          />
        )}
      </div>

      {activeView && (
        <ActiveFilters
          filters={activeView.filters}
          properties={properties}
          onRemove={(index) => viewDraft.removeFilterClause(index)}
          onClear={() => {
            viewDraft.clearFilters();
            setSearchInput("");
            setSearchQ("");
          }}
        />
      )}

      {(edits.conflict || headerMessage || viewDraft.viewError) && (
        <div className="col-conflict-banner" role="alert">
          <div className="col-conflict-text">
            <b>{edits.conflict ? t("collections.conflictTitle") : t("collections.errorTitle")}</b>
            <span>{edits.conflict?.message || headerMessage || viewDraft.viewError}</span>
          </div>
          <div className="col-conflict-actions">
            <button
              type="button"
              className="btn line"
              onClick={() => {
                viewDraft.setViewError(null);
                if (viewDraft.dirty) viewDraft.resetView();
                void refreshAll();
              }}
            >
              {t("common.reload")}
            </button>
          </div>
        </div>
      )}
      {query.queryError && queryResult && (
        <div className="col-stale-notice" role="status">
          <span>{query.queryError}</span>
          <button type="button" className="btn line" onClick={() => void refresh()}>
            {t("common.retry")}
          </button>
        </div>
      )}
      {hiddenByFilters && createdHidden && (
        <div className="col-hidden-notice" role="status">
          <span>{t("collections.hiddenByFilters")}</span>
          <button type="button" className="btn line" onClick={() => setCreatedHidden(null)}>
            {t("common.close")}
          </button>
        </div>
      )}

      <div className="col-canvas" data-kind={activeKind} aria-busy={query.queryState === "loading"}>
        {showLoading && (
          <div className="col-state col-state-loading" role="status">
            {t("collections.loading")}
          </div>
        )}
        {showError && (
          <div className="col-state col-state-error" role="alert">
            <b>{t("collections.loadFailed")}</b>
            <span>{query.queryError}</span>
            <button type="button" className="btn line col-retry-btn" onClick={() => void refresh()}>
              {t("common.retry")}
            </button>
          </div>
        )}
        {ready && showEmpty && (
          <div className="col-state col-state-empty">
            <b>{t("collections.noItemsYet")}</b>
            <p className="col-state-note">{t("collections.emptyHint")}</p>
            {canEdit && (
              <div className="col-state-actions">
                <button
                  type="button"
                  className="btn pri col-create-page-btn"
                  onClick={() => void createDocument()}
                >
                  {t("collections.newDocument")}
                </button>
                <button
                  type="button"
                  className="btn line col-link-docs-btn"
                  onClick={() => setLinkDocsOpen(true)}
                >
                  {t("collections.linkDocuments")}
                </button>
              </div>
            )}
          </div>
        )}
        {ready && showNoMatch && (
          <div className="col-state col-state-nomatch">
            <b>{t("collections.noMatchingItems")}</b>
            <p className="col-state-note">{t("collections.noMatchingItemsHint")}</p>
            <button
              type="button"
              className="btn line col-clear-filters-btn"
              onClick={() => {
                viewDraft.clearFilters();
                setSearchInput("");
                setSearchQ("");
              }}
            >
              {t("collections.clearFilters")}
            </button>
          </div>
        )}
        {ready && !showEmpty && !showNoMatch && activeView && activeKind === "table" && (
          <TableView
            collection={collection}
            fields={visibleFields}
            items={items}
            view={activeView}
            canEdit={canEdit}
            edits={edits}
            onPeek={(item) => setPeekItemId(item.id)}
            onOpenDocument={(item) => void openDocumentNote(item)}
            onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
            onDeleteItem={askDeleteItem}
            onMoveDirection={(item, direction) => void moveDirection(item, direction)}
            onResize={(propId, width) => viewDraft.setColumnWidth(propId, width)}
            onCreateDocument={() => void createDocument()}
            hasMore={Boolean(queryResult?.has_more)}
            summaries={displayedSummaries}
            lang={lang}
            onSummaryChange={(propId, op) => viewDraft.setPropertySummary(propId, op)}
          />
        )}
        {ready && !showEmpty && !showNoMatch && activeView && activeKind === "board" && (
          <BoardView
            collection={collection}
            fields={visibleFields}
            items={items}
            view={activeView}
            groupTotals={queryResult?.group_totals ?? []}
            groupProp={boardGroupProp}
            canEdit={canEdit}
            edits={edits}
            onPeek={(item) => setPeekItemId(item.id)}
            onOpenDocument={(item) => void openDocumentNote(item)}
            onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
            onDeleteItem={askDeleteItem}
            onMoveCardToLane={(item, key) => void moveCardToLane(item, key)}
            onQuickAdd={quickAdd}
            summaries={displayedSummaries}
            lang={lang}
          />
        )}
        {ready && !showEmpty && !showNoMatch && activeView && activeKind === "gallery" && (
          <GalleryView
            fields={visibleFields}
            items={items}
            view={activeView}
            canEdit={canEdit}
            resolvedCovers={resolvedCovers}
            onPeek={(item) => setPeekItemId(item.id)}
            onOpenDocument={(item) => void openDocumentNote(item)}
            onEditCover={openCoverPicker}
            onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
            onDeleteItem={askDeleteItem}
          />
        )}
        {ready && !showEmpty && !showNoMatch && activeView && activeKind === "list" && (
          <ListView
            fields={visibleFields}
            items={items}
            view={activeView}
            canEdit={canEdit}
            canManualReorder={canManualReorder}
            onPeek={(item) => setPeekItemId(item.id)}
            onOpenDocument={(item) => void openDocumentNote(item)}
            onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
            onDeleteItem={askDeleteItem}
            onMoveDirection={(item, direction) => void moveDirection(item, direction)}
            hasMore={Boolean(queryResult?.has_more)}
            summaries={displayedSummaries}
            lang={lang}
            onSummaryChange={(propId, op) => viewDraft.setPropertySummary(propId, op)}
          />
        )}
        {ready && !showEmpty && !showNoMatch && activeView && activeKind === "calendar" && (
          <CalendarView
            collection={collection}
            view={activeView}
            dateProperties={dateProperties}
            dateProp={calendarDateProp}
            year={calYear}
            month={calMonth}
            items={items}
            undatedItems={liveUndated}
            undatedHasMore={query.undatedHasMore}
            undatedPage={undatedPage}
            canEdit={canEdit}
            onMonthChange={(year, month) => {
              setCalYear(year);
              setCalMonth(month);
              setPage(1);
              setUndatedPage(1);
            }}
            onToday={() => {
              const today = parseDateParts(todayLocalDate());
              if (today) {
                setCalYear(today.year);
                setCalMonth(today.month);
              }
            }}
            onDatePropertyChange={(value) => viewDraft.changeCalendarDateProp(value)}
            onUndatedPage={(next) => setUndatedPage(next)}
            onPeek={(item) => setPeekItemId(item.id)}
            onDeleteItem={askDeleteItem}
            onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
            onOpenDocument={(item) => void openDocumentNote(item)}
            onCreateItem={(values, title) => {
              void edits
                .createItem(values, title ?? undefined, { createDocument: true })
                .then((res) => {
                  if (res.ok) setQueryNonce((n) => n + 1);
                });
            }}
            onMoveItemDate={(item, date) => void moveItemDate(item, date)}
          />
        )}
        {ready && activeKind !== "calendar" && totalPages && (
          <div className="col-pager col-canvas-pager">
            <button
              type="button"
              className="btn line"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t("collections.previousPage")}
            </button>
            <span className="col-page-number">{t("collections.pageNumber", { page })}</span>
            <button
              type="button"
              className="btn line"
              disabled={!queryResult?.has_more}
              onClick={() => setPage((p) => p + 1)}
            >
              {t("collections.nextPage")}
            </button>
          </div>
        )}
      </div>

      <ItemPeek
        item={peekItem}
        collection={collection}
        fields={peekFields}
        canEdit={canEdit}
        edits={edits}
        resolvedCover={peekItem ? (resolvedCovers.get(peekItem.id) ?? null) : null}
        onClose={() => setPeekItemId(null)}
        onEditCover={openCoverPicker}
        onOpenDocument={(item) => void openDocumentNote(item)}
        onPromote={promoteItem}
        onDuplicate={(item, createDocument) => void duplicateItem(item, createDocument)}
        onDeleteItem={askDeleteItem}
        onMoveDirection={(item, direction) => void moveDirection(item, direction)}
        onManageProperties={() => setPropManagerOpen(true)}
      />

      <CollectionSummarySheet
        open={summarySheetOpen}
        onOpenChange={setSummarySheetOpen}
        lang={lang}
        properties={properties}
        view={activeView}
        summaries={displayedSummaries}
        groupProp={summaryGroupProp}
        onSummaryChange={(propId, op) => viewDraft.setPropertySummary(propId, op)}
        returnFocusRef={summaryTriggerRef}
      />

      <CoverPicker
        open={coverPicker !== null}
        onOpenChange={(next) => {
          if (!next) setCoverPicker(null);
        }}
        target={
          coverPicker
            ? { kind: "item", collection_id: collection.id, id: coverPicker.itemId }
            : null
        }
        lang={lang}
        currentCover={coverPickerItem?.cover ?? ""}
        coversClient={coversClient}
        onApply={(cover) => applyItemCover(cover)}
        onRemove={() => removeItemCover()}
      />

      <CollectionAccessErrorContext.Provider value={onAccessError}>
        <LinkDocumentsDialog
          open={linkDocsOpen}
          onOpenChange={setLinkDocsOpen}
          collectionId={collection.id}
          collectionsClient={collectionsClient}
          invalidateRef={invalidateLinkCandidatesRef}
          onAttach={async (noteIds) => {
            const res = await edits.attachNotes(noteIds);
            if (res.ok) setQueryNonce((n) => n + 1);
            return { ok: res.ok, message: res.message, response: res.response };
          }}
        />

        <PropertyManagerDialog
          open={propManagerOpen}
          onOpenChange={setPropManagerOpen}
          collection={collection}
          collectionsClient={collectionsClient}
          propertiesClient={propertiesClient}
          refetchCollection={reloadCollection}
          onSaved={(updated) => {
            onCollectionUpdated(updated);
            edits.resetEditors();
            setQueryNonce((n) => n + 1);
          }}
          onNotify={onNotify}
        />
      </CollectionAccessErrorContext.Provider>

      <Dialog.Root
        open={settingsOpen}
        onOpenChange={(next) => !settingsBusy && setSettingsOpen(next)}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content dlg col-settings-dlg">
            <header className="col-dlg-head">
              <Dialog.Title className="col-dlg-title">{t("collections.settings")}</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="btn icon" aria-label={t("common.close")}>
                  <Icon name="x" />
                </button>
              </Dialog.Close>
            </header>
            <Dialog.Description className="col-dlg-desc">
              {t("collections.settingsDescription")}
            </Dialog.Description>
            <div className="col-settings-row">
              <span className="col-field-caption">{t("collections.iconLabel")}</span>
              <IconPickerMenu
                icon={settingsIcon}
                trigger={
                  <button
                    type="button"
                    className="btn line col-settings-icon-btn"
                    aria-label={t("collections.changeIcon")}
                  >
                    <Icon name="image" />
                    <span>{settingsIcon || "—"}</span>
                  </button>
                }
                onSelect={(value) => setSettingsIcon(value)}
              />
            </div>
            <label className="agent-field-label">
              <span>{t("collections.descriptionLabel")}</span>
              <textarea
                className="field col-settings-desc"
                rows={3}
                maxLength={300}
                aria-label={t("collections.descriptionLabel")}
                placeholder={t("collections.descriptionPlaceholder")}
                value={settingsDescription}
                onChange={(e) => setSettingsDescription(e.target.value)}
              />
            </label>
            {settingsError && (
              <div className="col-inline-error" role="alert">
                {settingsError}
              </div>
            )}
            <div className="col-dlg-actions">
              <button
                type="button"
                className="btn line"
                disabled={settingsBusy}
                onClick={() => setSettingsOpen(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn pri"
                disabled={settingsBusy}
                onClick={() => void saveSettings()}
              >
                {t("common.save")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={viewDialog !== null}
        onOpenChange={(next) => {
          if (!next) {
            setViewDialog(null);
            setViewDialogError(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content className="radix-content dlg col-view-dlg">
            <Dialog.Title className="col-dlg-title">
              {viewDialog?.mode === "rename"
                ? t("collections.renameView")
                : t("collections.addView")}
            </Dialog.Title>
            <Dialog.Description className="col-dlg-desc">
              {t("collections.viewDialogDescription")}
            </Dialog.Description>
            {viewDialog && (
              <form
                className="col-view-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitViewDialog();
                }}
              >
                <label className="agent-field-label">
                  <span>{t("collections.viewNameLabel")}</span>
                  <input
                    className="field"
                    autoFocus
                    maxLength={60}
                    aria-label={t("collections.viewNameLabel")}
                    value={viewDialog.name}
                    onChange={(e) => {
                      setViewDialog({ ...viewDialog, name: e.target.value });
                      setViewDialogError(null);
                    }}
                  />
                </label>
                {viewDialog.mode === "newCalendar" && (
                  <label className="agent-field-label">
                    <span>{t("collections.datePropertyLabel")}</span>
                    <select
                      className="field"
                      aria-label={t("collections.datePropertyLabel")}
                      value={viewDialog.datePropertyId}
                      onChange={(e) =>
                        setViewDialog({ ...viewDialog, datePropertyId: e.target.value })
                      }
                    >
                      {dateProperties.length === 0 && (
                        <option value="">{t("collections.noDateProperty")}</option>
                      )}
                      {dateProperties.map((prop) => (
                        <option key={prop.id} value={prop.id}>
                          {prop.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {viewDialogError && (
                  <div className="col-inline-error" role="alert">
                    {viewDialogError}
                  </div>
                )}
                <div className="col-dlg-actions">
                  <button type="button" className="btn line" onClick={() => setViewDialog(null)}>
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    className="btn pri"
                    disabled={viewDraft.savingView || !viewDialog.name.trim()}
                  >
                    {t("common.save")}
                  </button>
                </div>
              </form>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={confirm !== null}
        title={
          confirm?.kind === "deleteCollection"
            ? t("collections.deleteCollection")
            : confirm?.kind === "deleteItem"
              ? confirm.item.note_id
                ? t("collections.removeFromCollection")
                : t("collections.deleteStandaloneItem")
              : t("collections.deleteView")
        }
        body={
          confirm?.kind === "deleteCollection"
            ? t("collections.confirmDelete")
            : confirm?.kind === "deleteItem"
              ? confirm.item.note_id
                ? t("collections.confirmDetachItem")
                : t("collections.confirmDeleteStandalone")
              : t("collections.confirmDeleteView")
        }
        confirmLabel={
          confirm?.kind === "deleteCollection"
            ? t("collections.deleteCollection")
            : confirm?.kind === "deleteItem"
              ? confirm.item.note_id
                ? t("collections.removeFromCollection")
                : t("collections.deleteStandaloneItem")
              : t("collections.deleteView")
        }
        error={confirmError}
        busy={confirmBusy}
        onConfirm={() => void confirmAction()}
        onCancel={() => {
          if (!confirmBusy) {
            setConfirm(null);
            setConfirmError(null);
          }
        }}
      />
      <span className="vh" aria-live="polite" data-tool-panel={toolPanelOpen ? "open" : "closed"}>
        {edits.saveState.message ?? ""}
      </span>
    </Tabs.Root>
  );
}
