import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChatScope,
  ChatSessionDetailResponse,
  ChatSessionListResponse,
  ChatSessionMessage,
  ChatSessionMeta,
  WikiClient,
} from "../contracts/wiki";
import { currentLanguage } from "./i18n";

function storageKey(userId: string, workspaceId: string): string {
  return `gs:chat:active:${userId}:${workspaceId}`;
}

function readStoredSid(userId: string, workspaceId: string): string | null {
  if (!userId || !workspaceId) return null;
  try {
    return localStorage.getItem(storageKey(userId, workspaceId));
  } catch {
    return null;
  }
}

function writeStoredSid(userId: string, workspaceId: string, sid: string | null) {
  if (!userId || !workspaceId) return;
  try {
    const key = storageKey(userId, workspaceId);
    if (sid) localStorage.setItem(key, sid);
    else localStorage.removeItem(key);
  } catch {}
}

export function useChatSessions({
  api,
  authenticated,
  userId,
  workspaceId,
}: {
  api: WikiClient;
  authenticated: boolean;
  userId: string;
  workspaceId: string | null;
}) {
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const [activeSession, setActiveSession] = useState<ChatSessionMeta | null>(null);
  const [loadedMessages, setLoadedMessages] = useState<{
    sessionId: string;
    items: ChatSessionMessage[];
    seq: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [mutating, setMutating] = useState(false);

  const epochRef = useRef(0);
  const detailSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const activeSessionRef = useRef<ChatSessionMeta | null>(null);
  activeSessionRef.current = activeSession;
  const ctxRef = useRef({ userId, workspaceId: workspaceId ?? "" });
  ctxRef.current = { userId, workspaceId: workspaceId ?? "" };
  const activeKey = authenticated && userId && workspaceId ? `${userId}:${workspaceId}` : "";
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  const reset = useCallback(() => {
    epochRef.current++;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    setSessions([]);
    setActiveSession(null);
    setLoadedMessages(null);
    setLoading(false);
    setDetailLoading(false);
    setError("");
    setMutating(false);
  }, []);

  useEffect(() => {
    reset();
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, [activeKey, reset]);

  const openSession = useCallback(
    async (sid: string) => {
      const key = activeKeyRef.current;
      if (!key || !sid) return false;
      const epoch = epochRef.current;
      const seq = ++detailSeqRef.current;
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;
      setDetailLoading(true);
      setError("");
      try {
        const lang = currentLanguage();
        const detail = await api<ChatSessionDetailResponse>(
          `/agent/sessions/${encodeURIComponent(sid)}?lang=${lang}`,
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted || epoch !== epochRef.current || seq !== detailSeqRef.current) {
          return false;
        }
        setActiveSession(detail.session);
        setSessions((prev) => {
          const rest = prev.filter((s) => s.id !== detail.session.id);
          return [detail.session, ...rest].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        });
        setLoadedMessages({ sessionId: detail.session.id, items: detail.messages, seq });
        writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, detail.session.id);
        return true;
      } catch (err) {
        if (ctrl.signal.aborted || epoch !== epochRef.current || seq !== detailSeqRef.current) {
          return false;
        }
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        if (status === 404) {
          setSessions((prev) => prev.filter((s) => s.id !== sid));
          setActiveSession((cur) => (cur?.id === sid ? null : cur));
          if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
            writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
          }
          setError("expired");
        } else {
          setError("unavailable");
        }
        return false;
      } finally {
        if (epoch === epochRef.current && seq === detailSeqRef.current) {
          detailAbortRef.current = null;
          setDetailLoading(false);
        }
      }
    },
    [api],
  );

  const loadList = useCallback(
    async (opts?: { restoreActive?: boolean }) => {
      const key = activeKeyRef.current;
      if (!key) return;
      const epoch = epochRef.current;
      listAbortRef.current?.abort();
      const ctrl = new AbortController();
      listAbortRef.current = ctrl;
      setLoading(true);
      setError("");
      try {
        const res = await api<ChatSessionListResponse>(
          `/agent/sessions?lang=${currentLanguage()}`,
          {
            signal: ctrl.signal,
          },
        );
        if (ctrl.signal.aborted || epoch !== epochRef.current) return;
        const list = Array.isArray(res.sessions) ? res.sessions : [];
        setSessions(list);
        if (opts?.restoreActive) {
          const stored = readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId);
          const pick = (stored && list.find((s) => s.id === stored)) || list[0] || null;
          if (pick) {
            void openSession(pick.id);
          } else if (stored) {
            writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
          }
        }
      } catch {
        if (ctrl.signal.aborted || epoch !== epochRef.current) return;
        setError("unavailable");
      } finally {
        if (epoch === epochRef.current) {
          listAbortRef.current = null;
          setLoading(false);
        }
      }
    },
    [api, openSession],
  );

  const createSession = useCallback(
    async (scope: ChatScope, title?: string): Promise<ChatSessionMeta | null> => {
      const key = activeKeyRef.current;
      if (!key) return null;
      const epoch = epochRef.current;
      setMutating(true);
      setError("");
      try {
        const created = await api<ChatSessionMeta>("/agent/sessions", {
          method: "POST",
          body: { scope, ...(title ? { title } : {}), lang: currentLanguage() },
        });
        if (epoch !== epochRef.current) return null;
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        setActiveSession(created);
        writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, created.id);
        return created;
      } catch (err) {
        if (epoch !== epochRef.current) return null;
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        setError(status === 409 ? "limit" : "unavailable");
        return null;
      } finally {
        if (epoch === epochRef.current) setMutating(false);
      }
    },
    [api],
  );

  const renameSession = useCallback(
    async (sid: string, expectedRev: number, title: string): Promise<boolean> => {
      const trimmed = title.trim();
      if (!trimmed || !activeKeyRef.current) return false;
      const epoch = epochRef.current;
      setMutating(true);
      setError("");
      try {
        const updated = await api<ChatSessionMeta>(
          `/agent/sessions/${encodeURIComponent(sid)}?lang=${currentLanguage()}`,
          {
            method: "PATCH",
            body: { expected_rev: expectedRev, title: trimmed },
          },
        );
        if (epoch !== epochRef.current) return false;
        setSessions((prev) =>
          [updated, ...prev.filter((s) => s.id !== updated.id)].sort((a, b) =>
            b.updated_at.localeCompare(a.updated_at),
          ),
        );
        setActiveSession((cur) => (cur?.id === updated.id ? updated : cur));
        return true;
      } catch (err) {
        if (epoch !== epochRef.current) return false;
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        setError(status === 409 ? "stale" : status === 404 ? "expired" : "unavailable");
        if (status === 409 || status === 404) {
          void loadList();
        }
        return false;
      } finally {
        if (epoch === epochRef.current) setMutating(false);
      }
    },
    [api, loadList],
  );

  const deleteSession = useCallback(
    async (sid: string): Promise<boolean> => {
      if (!activeKeyRef.current) return false;
      const epoch = epochRef.current;
      setMutating(true);
      setError("");
      try {
        await api(`/agent/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
        if (epoch !== epochRef.current) return false;
        setSessions((prev) => prev.filter((s) => s.id !== sid));
        setActiveSession((cur) => (cur?.id === sid ? null : cur));
        setLoadedMessages((cur) => (cur?.sessionId === sid ? null : cur));
        if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
          writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
        }
        return true;
      } catch (err) {
        if (epoch !== epochRef.current) return false;
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        if (status === 404) {
          setSessions((prev) => prev.filter((s) => s.id !== sid));
          setActiveSession((cur) => (cur?.id === sid ? null : cur));
          setError("expired");
        } else {
          setError("unavailable");
        }
        return false;
      } finally {
        if (epoch === epochRef.current) setMutating(false);
      }
    },
    [api],
  );

  const commitMeta = useCallback((meta: ChatSessionMeta) => {
    setActiveSession(meta);
    setSessions((prev) =>
      [meta, ...prev.filter((s) => s.id !== meta.id)].sort((a, b) =>
        b.updated_at.localeCompare(a.updated_at),
      ),
    );
    writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, meta.id);
  }, []);

  const startNewDraft = useCallback(() => {
    detailSeqRef.current++;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    setActiveSession(null);
    setLoadedMessages(null);
    setDetailLoading(false);
    setError("");
    writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
  }, []);

  const revalidate = useCallback(async () => {
    if (!activeKeyRef.current) return;
    const activeId = activeSessionRef.current?.id;
    await loadList();
    if (activeId && activeSessionRef.current?.id === activeId) {
      await openSession(activeId);
    }
  }, [loadList, openSession]);

  return {
    sessions,
    activeSession,
    loadedMessages,
    loading,
    detailLoading,
    error,
    mutating,
    loadList,
    revalidate,
    openSession,
    createSession,
    renameSession,
    deleteSession,
    commitMeta,
    startNewDraft,
    reset,
    clearError: () => setError(""),
  };
}
