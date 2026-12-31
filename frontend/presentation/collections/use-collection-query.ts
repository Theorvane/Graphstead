import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  Collection,
  CollectionItem,
  CollectionQueryResponse,
  CollectionQuerySummaries,
  CollectionsPort,
  CollectionSummaryPreference,
  FilterClause,
  SortSpec,
} from "../../contracts/collections";
import { buildQueryPayload } from "../../domain/collection-views";
import { translateCollectionError } from "../properties/use-catalog-draft";

export interface CollectionQueryConfig {
  viewId: string | null;
  kind: "table" | "board" | "gallery" | "list" | "calendar";
  filters: FilterClause[];
  filterMatch: "and" | "or";
  sorts: SortSpec[];
  groupBy: string | null;
  summaries: CollectionSummaryPreference[];
  datePropertyId: string | null;
  page: number;
  undatedPage: number;
  searchQ: string;
  lang: "ko" | "en";
  calYear: number;
  calMonth: number;
  nonce: number;
}

/** Runs the collection query (including calendar undated page) with strict
 *  request generation and S+B tokens where the contract requires them. */
export function useCollectionQuery({
  collectionsClient,
  collection,
  config,
  paused,
  onAccessError,
  onItems,
  onCollectionSnapshot,
  onConflict,
  onApplied,
}: {
  collectionsClient: CollectionsPort;
  collection: Collection | null;
  config: CollectionQueryConfig;
  paused: boolean;
  onAccessError: (error: unknown, message: string) => void;
  onItems: (items: CollectionItem[], undated: boolean) => void;
  onCollectionSnapshot: (collection: Collection) => void;
  onConflict: (message: string) => void;
  onApplied?: (response: CollectionQueryResponse) => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [queryResult, setQueryResult] = useState<CollectionQueryResponse | null>(null);
  const [resultKey, setResultKey] = useState<string | null>(null);
  const [undatedItems, setUndatedItems] = useState<CollectionItem[]>([]);
  const [undatedHasMore, setUndatedHasMore] = useState(false);
  const [queryState, setQueryState] = useState<"loading" | "ready" | "error">("loading");
  const [queryError, setQueryError] = useState("");
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const onItemsRef = useRef(onItems);
  onItemsRef.current = onItems;
  const onSnapshotRef = useRef(onCollectionSnapshot);
  onSnapshotRef.current = onCollectionSnapshot;
  const onConflictRef = useRef(onConflict);
  onConflictRef.current = onConflict;
  const onAppliedRef = useRef(onApplied);
  onAppliedRef.current = onApplied;

  useEffect(() => {
    setQueryResult(null);
    setResultKey(null);
    setUndatedItems([]);
    setUndatedHasMore(false);
    setQueryState("loading");
    setQueryError("");
  }, [collection?.id]);

  const collectionId = collection?.id ?? "";
  const collectionRev = collection?.rev ?? 0;
  const collectionContentRev = collection?.content_rev ?? 0;
  const summarySpecs = config.summaries;
  const resultKeyForConfig = JSON.stringify({
    collectionId,
    viewId: config.viewId,
    kind: config.kind,
    filters: config.filters,
    filterMatch: config.filterMatch,
    sorts: config.sorts,
    groupBy: config.groupBy,
    summaries: summarySpecs,
    datePropertyId: config.datePropertyId,
    page: config.page,
    searchQ: config.searchQ,
    lang: config.lang,
    calYear: config.calYear,
    calMonth: config.calMonth,
    nonce: config.nonce,
  });

  useEffect(() => {
    if (paused || !collectionId || !collection) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++seqRef.current;
    setResultKey(null);
    setQueryState("loading");
    setQueryError("");
    const limit =
      config.kind === "board" || config.kind === "gallery"
        ? 200
        : config.kind === "calendar"
          ? 500
          : 50;
    const isCalendar = config.kind === "calendar";
    const needsTokens =
      config.page > 1 || config.groupBy !== null || isCalendar || config.datePropertyId !== null;
    const tokens = needsTokens
      ? {
          expectedCollectionRev: collectionRev,
          expectedContentRev: collectionContentRev,
        }
      : {};
    const monthFrom = `${config.calYear}-${String(config.calMonth).padStart(2, "0")}-01`;
    const monthLastDay = new Date(config.calYear, config.calMonth, 0).getDate();
    const monthTo = `${config.calYear}-${String(config.calMonth).padStart(2, "0")}-${String(monthLastDay).padStart(2, "0")}`;
    const mainPayload = buildQueryPayload({
      viewId: config.viewId,
      q: config.searchQ,
      filters: config.filters,
      filterMatch: config.filterMatch,
      sorts: config.sorts,
      groupBy: config.groupBy !== null || config.kind === "board" ? config.groupBy : undefined,
      datePropertyId: isCalendar ? config.datePropertyId : undefined,
      dateFrom: isCalendar ? monthFrom : undefined,
      dateTo: isCalendar ? monthTo : undefined,
      page: config.page,
      limit,
      lang: config.lang,
      ...tokens,
    });
    if (summarySpecs.length > 0) {
      mainPayload.summaries = summarySpecs.map((spec) => ({
        property_id: spec.property_id,
        op: spec.op,
      }));
    }
    collectionsClient
      .query(collectionId, mainPayload, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        onAppliedRef.current?.(res);
        setQueryResult(res);
        setResultKey(resultKeyForConfig);
        setQueryState("ready");
        onItemsRef.current(res.items, false);
        if (
          res.collection.rev !== collectionRev ||
          res.collection.content_rev !== collectionContentRev ||
          res.collection.item_count !== collection.item_count ||
          res.collection.document_count !== collection.document_count ||
          res.collection.name !== collection.name
        ) {
          onSnapshotRef.current(res.collection);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if ((error as { name?: string })?.name === "AbortError") return;
        const message = translateCollectionError(error, (key) => tRef.current(key as never));
        onAccessError(error, message);
        setQueryError(message);
        setResultKey(null);
        setQueryState("error");
        const status =
          error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status)
            : 0;
        if (status === 409) onConflictRef.current(message);
      });

    if (isCalendar && config.datePropertyId) {
      const undatedPayload = buildQueryPayload({
        viewId: config.viewId,
        q: config.searchQ,
        filters: config.filters,
        filterMatch: config.filterMatch,
        sorts: config.sorts,
        datePropertyId: config.datePropertyId,
        undatedOnly: true,
        page: config.undatedPage,
        limit: 200,
        lang: config.lang,
        ...tokens,
      });
      collectionsClient
        .query(collectionId, undatedPayload, controller.signal)
        .then((res) => {
          if (controller.signal.aborted || seq !== seqRef.current) return;
          setUndatedItems(res.items);
          setUndatedHasMore(res.has_more);
          onItemsRef.current(res.items, true);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || seq !== seqRef.current) return;
          onAccessError(
            error,
            translateCollectionError(error, (key) => tRef.current(key as never)),
          );
          setUndatedItems([]);
          setUndatedHasMore(false);
        });
    } else {
      setUndatedItems([]);
      setUndatedHasMore(false);
    }
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    paused,
    onAccessError,
    collectionId,
    collectionRev,
    collectionContentRev,
    config.viewId,
    config.kind,
    JSON.stringify(config.filters),
    config.filterMatch,
    JSON.stringify(config.sorts),
    config.groupBy,
    JSON.stringify(config.summaries),
    config.datePropertyId,
    config.page,
    config.undatedPage,
    config.searchQ,
    config.lang,
    config.calYear,
    config.calMonth,
    config.nonce,
  ]);

  const invalidateQuery = useCallback((message?: string, discardRows = false) => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (discardRows) {
      setQueryResult(null);
      setUndatedItems([]);
      setUndatedHasMore(false);
    }
    setResultKey(null);
    setQueryError(message ?? "");
    setQueryState(message ? "error" : "loading");
  }, []);

  const summaries: CollectionQuerySummaries | null =
    resultKey === resultKeyForConfig && queryResult?.summaries ? queryResult.summaries : null;

  return {
    queryResult,
    summaries,
    invalidateQuery,
    undatedItems,
    undatedHasMore,
    queryState,
    queryError,
    resetQuery: () => {
      setQueryResult(null);
      setResultKey(null);
      setQueryState("loading");
    },
  };
}
