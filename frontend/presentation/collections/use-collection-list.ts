import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Collection,
  CollectionListResponse,
  CollectionsPort,
} from "../../contracts/collections";
import { translateCollectionError } from "../properties/use-catalog-draft";

export function useCollectionList({
  collectionsClient,
  workspaceId,
  clearEpoch,
  lang,
}: {
  collectionsClient: CollectionsPort;
  workspaceId: string | null;
  clearEpoch: number;
  lang: "ko" | "en";
}) {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<{ seq: number; offset: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const loadingRef = useRef(false);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const langRef = useRef(lang);
  langRef.current = lang;
  const clientRef = useRef(collectionsClient);
  clientRef.current = collectionsClient;

  const fetchPage = useCallback(async (offset: number, append: boolean, seq: number) => {
    const res: CollectionListResponse = await clientRef.current.list({
      limit: 100,
      offset,
      lang: langRef.current,
    });
    if (seq !== seqRef.current) return false;
    const incoming = Array.isArray(res.collections) ? res.collections : [];
    setCollections((prev) => {
      if (!append) return incoming;
      const seen = new Set(prev.map((item) => item.id));
      return [...prev, ...incoming.filter((item) => !seen.has(item.id))];
    });
    setCursor(
      res.has_more && typeof res.next_offset === "number" ? { seq, offset: res.next_offset } : null,
    );
    setError(null);
    return true;
  }, []);

  const refresh = useCallback(async () => {
    if (!workspaceRef.current) return;
    const seq = ++seqRef.current;
    loadingRef.current = true;
    setLoading(true);
    try {
      await fetchPage(0, false, seq);
    } catch (err) {
      if (seq === seqRef.current) {
        setError(translateCollectionError(err, (key) => key));
      }
    } finally {
      if (seq === seqRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    const current = cursor;
    if (!current || loadingRef.current || current.seq !== seqRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    try {
      await fetchPage(current.offset, true, current.seq);
    } catch (err) {
      if (current.seq === seqRef.current) {
        setError(translateCollectionError(err, (key) => key));
      }
    } finally {
      if (current.seq === seqRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [cursor, fetchPage]);

  useEffect(() => {
    seqRef.current += 1;
    setCollections([]);
    setCursor(null);
    setError(null);
    setLoading(false);
    loadingRef.current = false;
    if (!workspaceId) return;
    void refresh();
  }, [workspaceId, clearEpoch, lang, refresh]);

  const upsert = useCallback((collection: Collection) => {
    setCollections((prev) => {
      const exists = prev.some((item) => item.id === collection.id);
      if (!exists) return [collection, ...prev];
      return prev.map((item) => (item.id === collection.id ? { ...item, ...collection } : item));
    });
  }, []);

  const updateMeta = useCallback((id: string, patch: Partial<Collection>) => {
    setCollections((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  const remove = useCallback((id: string) => {
    setCollections((prev) => prev.filter((item) => item.id !== id));
  }, []);

  return {
    collections,
    error,
    cursor,
    loading,
    refresh,
    loadMore,
    upsert,
    updateMeta,
    remove,
  };
}
