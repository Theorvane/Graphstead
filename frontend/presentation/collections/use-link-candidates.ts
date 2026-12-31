import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AttachCandidate,
  AttachCandidatesResponse,
  AttachNotesResponse,
  CollectionsPort,
} from "../../contracts/collections";
import {
  CollectionAccessErrorContext,
  isCollectionAccessDenied,
  translateCollectionError,
} from "../properties/use-catalog-draft";

export const MAX_ATTACH_SELECTION = 100;

function dedupeCandidates(items: AttachCandidate[]): AttachCandidate[] {
  const seen = new Set<string>();
  const out: AttachCandidate[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== "string" || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** Candidate search, cross-page selection preservation and ID revalidation. */
export function useLinkCandidates({
  open,
  collectionId,
  collectionsClient,
  onAttach,
  invalidateRef,
}: {
  open: boolean;
  collectionId: string;
  collectionsClient: CollectionsPort;
  invalidateRef?: { current: () => void };
  onAttach: (noteIds: string[]) => Promise<{
    ok: boolean;
    message?: string;
    response?: AttachNotesResponse;
  }>;
}) {
  const { t } = useTranslation();
  const onAccessError = useContext(CollectionAccessErrorContext);
  const tRef = useRef(t);
  tRef.current = t;
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [items, setItems] = useState<AttachCandidate[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, AttachCandidate>>(() => new Map());
  const [capNotice, setCapNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seqRef = useRef(0);
  const sessionRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const selectedRef = useRef<Map<string, AttachCandidate>>(new Map());
  const itemsRef = useRef<AttachCandidate[]>([]);
  const queryRef = useRef(query);
  const openRef = useRef(open);
  const busyRef = useRef(busy);
  const composingRef = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  selectedRef.current = selected;
  queryRef.current = query;
  openRef.current = open;
  busyRef.current = busy;

  function updateSelected(next: Map<string, AttachCandidate>) {
    selectedRef.current = next;
    setSelected(next);
  }
  function reconcileSelected(
    prev: Map<string, AttachCandidate>,
    incoming: AttachCandidate[],
  ): Map<string, AttachCandidate> {
    let changed = false;
    const next = new Map(prev);
    for (const item of incoming) {
      const current = next.get(item.id);
      if (!current) continue;
      if (item.already_linked) {
        next.delete(item.id);
        changed = true;
      } else if (
        current.title !== item.title ||
        current.icon !== item.icon ||
        current.already_linked !== item.already_linked
      ) {
        next.set(item.id, item);
        changed = true;
      }
    }
    return changed ? next : prev;
  }
  function clearCandidatesAndSelection() {
    itemsRef.current = [];
    setItems([]);
    setNextCursor(null);
    setHasMore(false);
    updateSelected(new Map());
  }
  function resetCandidates() {
    abortRef.current?.abort();
    abortRef.current = null;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    seqRef.current += 1;
    clearCandidatesAndSelection();
    setLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    setCapNotice(null);
    setError(null);
  }
  if (invalidateRef) invalidateRef.current = resetCandidates;
  function handleAccessError(error: unknown) {
    if (!isCollectionAccessDenied(error)) return false;
    clearCandidatesAndSelection();
    onAccessError(
      error,
      translateCollectionError(error, (key) => tRef.current(key as never)),
    );
    return true;
  }
  async function verifySelectedOutsideVisible(
    visibleItems: AttachCandidate[],
    controller: AbortController,
    seq: number,
  ) {
    const visibleIds = new Set(visibleItems.map((item) => item.id));
    const targetIds = [...selectedRef.current.keys()].filter((id) => !visibleIds.has(id));
    for (let offset = 0; offset < targetIds.length; offset += MAX_ATTACH_SELECTION) {
      if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
      const chunk = targetIds.slice(offset, offset + MAX_ATTACH_SELECTION);
      try {
        const res = await collectionsClient.attachCandidates(
          collectionId,
          { ids: chunk },
          controller.signal,
        );
        if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
        const returned = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        const byId = new Map(returned.map((item) => [item.id, item]));
        const next = new Map(selectedRef.current);
        let changed = false;
        for (const id of chunk) {
          if (!next.has(id)) continue;
          const match = byId.get(id);
          if (!match || match.already_linked) {
            next.delete(id);
            changed = true;
            continue;
          }
          const current = next.get(id);
          if (current && (match.title !== current.title || match.icon !== current.icon)) {
            next.set(id, match);
            changed = true;
          }
        }
        if (changed) updateSelected(next);
      } catch (err) {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if ((err as { name?: string })?.name === "AbortError") return;
        if (handleAccessError(err)) return;
      }
    }
  }

  useEffect(() => {
    sessionRef.current += 1;
    resetCandidates();
    if (!open) return;
    setSearchInput("");
    setQuery("");
    setBusy(false);
    setComposing(false);
    composingRef.current = false;
  }, [open]);

  useEffect(() => {
    if (!open || composing) return;
    const handle = window.setTimeout(() => setQuery(searchInput.trim()), 220);
    return () => window.clearTimeout(handle);
  }, [open, searchInput, composing]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setLoadError(null);
    collectionsClient
      .attachCandidates(collectionId, { q: query, limit: 50 }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const incoming = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        itemsRef.current = incoming;
        setItems(incoming);
        setNextCursor(res?.next_cursor ?? null);
        setHasMore(Boolean(res?.has_more));
        updateSelected(reconcileSelected(selectedRef.current, incoming));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if ((err as { name?: string })?.name === "AbortError") return;
        handleAccessError(err);
        setLoadError(tRef.current("collections.linkDocumentsLoadFailed"));
        itemsRef.current = [];
        setItems([]);
        setNextCursor(null);
        setHasMore(false);
        setLoading(false);
      });
    return () => {
      controller.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [open, query, collectionId, collectionsClient]);

  async function refreshCandidates() {
    if (!openRef.current || composingRef.current || busyRef.current) return;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    const previousItems = itemsRef.current;
    const targetCount = Math.max(50, previousItems.length);
    const term = queryRef.current;
    const fetched: AttachCandidate[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    const apply = async (nextCursorValue: string | null, more: boolean) => {
      itemsRef.current = fetched;
      setItems(fetched);
      setNextCursor(nextCursorValue);
      setHasMore(more);
      updateSelected(reconcileSelected(selectedRef.current, fetched));
      await verifySelectedOutsideVisible(fetched, controller, seq);
    };
    try {
      while (true) {
        const res: AttachCandidatesResponse = await collectionsClient.attachCandidates(
          collectionId,
          { q: term, limit: 50, ...(cursor ? { cursor } : {}) },
          controller.signal,
        );
        if (controller.signal.aborted || seq !== seqRef.current || !openRef.current) return;
        const pageItems = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
        for (const item of pageItems) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          fetched.push(item);
        }
        const more = Boolean(res?.has_more) && typeof res?.next_cursor === "string";
        if (!more) {
          await apply(null, false);
          return;
        }
        if (fetched.length >= targetCount) {
          await apply(res?.next_cursor ?? null, true);
          return;
        }
        cursor = res?.next_cursor ?? null;
        if (!cursor) {
          await apply(null, false);
          return;
        }
      }
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if ((err as { name?: string })?.name === "AbortError") return;
      handleAccessError(err);
      setLoadError(tRef.current("collections.linkDocumentsLoadFailed"));
    }
  }
  refreshRef.current = refreshCandidates;

  useEffect(() => {
    if (!open) return;
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      void refreshRef.current();
    };
    const onOnline = () => void refreshRef.current();
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [open]);

  async function loadMore() {
    if (!hasMore || !nextCursor || loadingMore || loading || busy) return;
    const seq = seqRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const res = await collectionsClient.attachCandidates(
        collectionId,
        { q: query, limit: 50, cursor: nextCursor },
        controller.signal,
      );
      if (controller.signal.aborted || seq !== seqRef.current) return;
      const incoming = dedupeCandidates(Array.isArray(res?.items) ? res.items : []);
      const prevItems = itemsRef.current;
      const existingIds = new Set(prevItems.map((item) => item.id));
      const merged = [...prevItems, ...incoming.filter((item) => !existingIds.has(item.id))];
      itemsRef.current = merged;
      setItems(merged);
      setNextCursor(res?.next_cursor ?? null);
      setHasMore(Boolean(res?.has_more));
      updateSelected(reconcileSelected(selectedRef.current, incoming));
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current) return;
      if ((err as { name?: string })?.name === "AbortError") return;
      handleAccessError(err);
      setLoadError(tRef.current("collections.linkDocumentsLoadFailed"));
    } finally {
      if (seq === seqRef.current) setLoadingMore(false);
    }
  }

  function toggleCandidate(candidate: AttachCandidate) {
    if (candidate.already_linked || busy) return;
    const current = selectedRef.current;
    if (current.has(candidate.id)) {
      const next = new Map(current);
      next.delete(candidate.id);
      updateSelected(next);
      setCapNotice(null);
      return;
    }
    if (current.size >= MAX_ATTACH_SELECTION) {
      setCapNotice(tRef.current("collections.linkDocumentsLimit", { max: MAX_ATTACH_SELECTION }));
      return;
    }
    const next = new Map(current);
    next.set(candidate.id, candidate);
    updateSelected(next);
    setCapNotice(null);
    setError(null);
  }

  async function submit(): Promise<boolean> {
    if (composingRef.current || busy) return false;
    if (selectedRef.current.size === 0) {
      setError(tRef.current("collections.linkDocumentsSelectHint"));
      return false;
    }
    const session = sessionRef.current;
    setBusy(true);
    setError(null);
    setCapNotice(null);
    const submitted = new Set(selectedRef.current.keys());
    try {
      const res = await onAttach([...submitted]);
      if (session !== sessionRef.current || !openRef.current) return false;
      if (res.ok) {
        const response = res.response;
        const attachedIds = new Set(
          (response?.attached ?? [])
            .map((item) => item.note_id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        );
        const alreadyIds = new Set(response?.already_attached ?? []);
        const completed = new Set<string>(response ? [...attachedIds, ...alreadyIds] : submitted);
        const next = new Map(selectedRef.current);
        for (const id of completed) next.delete(id);
        updateSelected(next);
        const nextItems = itemsRef.current.map((item) =>
          completed.has(item.id) ? { ...item, already_linked: true } : item,
        );
        itemsRef.current = nextItems;
        setItems(nextItems);
        return next.size === 0;
      }
      setError(res.message || tRef.current("errors.requestFailed"));
      return false;
    } catch (err) {
      if (session !== sessionRef.current || !openRef.current) return false;
      handleAccessError(err);
      setError(tRef.current("errors.requestFailed"));
      return false;
    } finally {
      if (session === sessionRef.current) setBusy(false);
    }
  }

  return {
    searchInput,
    setSearchInput,
    setComposing: (value: boolean) => {
      composingRef.current = value;
      setComposing(value);
    },
    composingRef,
    items,
    loading,
    loadingMore,
    hasMore,
    nextCursor,
    loadError,
    selected,
    capNotice,
    error,
    setError,
    busy,
    loadMore,
    toggleCandidate,
    submit,
  };
}
