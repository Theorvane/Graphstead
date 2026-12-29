import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChatScope,
  ChatSessionDetailResponse,
  ChatSessionListResponse,
  ChatSessionMessage,
  ChatSessionMeta,
  WikiClient,
} from "../contracts/wiki";
import { currentLanguage, i18n } from "./i18n";

export interface ChatPendingTurn {
  id: string;
  rev: number;
  fingerprint: string;
  createdAt: number;
}

type PendingDetail = {
  sessionId: string;
  turnId: string;
  rev: number;
  status: "pending_projection" | "legacy";
};

const PENDING_PREFIX = "gs:chat:pending:v1:";
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/i;
const pendingMemory = new Map<string, ChatPendingTurn>();

function pendingStorageKey(scopeKey: string, sid: string): string {
  return `${PENDING_PREFIX}${scopeKey}:${sid}`;
}

function validatePending(value: unknown): ChatPendingTurn | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.some((key) => !["id", "rev", "fingerprint", "createdAt"].includes(key))) return null;
  const { id, rev, fingerprint, createdAt } = raw;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1) return null;
  if (typeof fingerprint !== "string" || !FINGERPRINT_RE.test(fingerprint)) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  const age = Date.now() - createdAt;
  if (age < 0 || age > PENDING_MAX_AGE_MS) return null;
  return { id, rev, fingerprint, createdAt };
}

function pendingRead(key: string): ChatPendingTurn | null {
  let raw: string | null = null;
  let storageAvailable = false;
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      raw = window.sessionStorage.getItem(key);
      storageAvailable = true;
    }
  } catch {
    storageAvailable = false;
  }
  if (storageAvailable && raw !== null) {
    try {
      const parsed = validatePending(JSON.parse(raw));
      if (parsed) {
        pendingMemory.set(key, parsed);
        return parsed;
      }
    } catch {}
    pendingMemory.delete(key);
    try {
      window.sessionStorage.removeItem(key);
    } catch {}
    return null;
  }
  const memory = pendingMemory.get(key);
  if (memory) {
    const parsed = validatePending(memory);
    if (parsed) {
      pendingMemory.set(key, parsed);
      return parsed;
    }
    pendingMemory.delete(key);
  }
  return null;
}

function pendingWrite(key: string, value: ChatPendingTurn) {
  pendingMemory.set(key, value);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(key, JSON.stringify(value));
    }
  } catch {}
}

function pendingRemove(key: string) {
  pendingMemory.delete(key);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.removeItem(key);
    }
  } catch {}
}

function pendingStorageKeys(): string[] {
  const keys: string[] = [];
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      for (let index = 0; index < window.sessionStorage.length; index += 1) {
        const key = window.sessionStorage.key(index);
        if (key && key.startsWith(PENDING_PREFIX)) keys.push(key);
      }
    }
  } catch {}
  return keys;
}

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
  const [, setDetailPendingState] = useState<PendingDetail | null>(null);
  const detailPendingRef = useRef<PendingDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [mutating, setMutating] = useState(false);
  const [pendingVersion, setPendingVersion] = useState(0);
  const [transcriptResetVersion, setTranscriptResetVersion] = useState(0);

  const epochRef = useRef(0);
  const detailSeqRef = useRef(0);
  const detailLoadingRef = useRef(false);
  const selectionSeqRef = useRef(0);
  const intendedSessionIdRef = useRef<string | null>(null);
  const deletedActiveSidRef = useRef<string | null>(null);
  const detailTargetIdRef = useRef<string | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const activeSessionRef = useRef<ChatSessionMeta | null>(null);
  activeSessionRef.current = activeSession;
  const ctxRef = useRef({ userId, workspaceId: workspaceId ?? "" });
  ctxRef.current = { userId, workspaceId: workspaceId ?? "" };
  const activeKey = authenticated && userId && workspaceId ? `${userId}:${workspaceId}` : "";
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const previousActiveKeyRef = useRef("");
  const bumpPending = useCallback(() => setPendingVersion((value) => value + 1), []);
  const updateDetailPending = useCallback(
    (value: PendingDetail | null | ((cur: PendingDetail | null) => PendingDetail | null)) => {
      const next = typeof value === "function" ? value(detailPendingRef.current) : value;
      detailPendingRef.current = next;
      setDetailPendingState(next);
    },
    [],
  );

  const pendingFor = useCallback((sid: string): ChatPendingTurn | null => {
    const key = activeKeyRef.current;
    if (!key || !sid) return null;
    return pendingRead(pendingStorageKey(key, sid));
  }, []);

  const rememberPending = useCallback(
    (sid: string, value: ChatPendingTurn): boolean => {
      const key = activeKeyRef.current;
      const valid = validatePending(value);
      if (!key || !sid || !valid) return false;
      pendingWrite(pendingStorageKey(key, sid), {
        id: valid.id,
        rev: valid.rev,
        fingerprint: valid.fingerprint,
        createdAt: valid.createdAt,
      });
      bumpPending();
      return true;
    },
    [bumpPending],
  );

  const clearPending = useCallback(
    (sid: string, turnId?: string): void => {
      const key = activeKeyRef.current;
      if (!key || !sid) return;
      const storage = pendingStorageKey(key, sid);
      const existing = pendingRead(storage);
      if (!turnId || (existing && existing.id === turnId)) {
        pendingRemove(storage);
        bumpPending();
      }
      updateDetailPending((cur) => {
        if (!cur || cur.sessionId !== sid) return cur;
        if (turnId && cur.turnId !== turnId) return cur;
        return null;
      });
    },
    [bumpPending, updateDetailPending],
  );

  const clearAllPending = useCallback((): void => {
    for (const key of pendingStorageKeys()) pendingRemove(key);
    for (const key of [...pendingMemory.keys()]) {
      if (key.startsWith(PENDING_PREFIX)) pendingMemory.delete(key);
    }
    bumpPending();
  }, [bumpPending]);

  const getContext = useCallback(
    () => ({
      key: activeKeyRef.current,
      userId: ctxRef.current.userId,
      workspaceId: ctxRef.current.workspaceId,
      epoch: epochRef.current,
      active: activeSessionRef.current,
    }),
    [],
  );

  const getSelection = useCallback(
    () => ({
      seq: selectionSeqRef.current,
      sid: intendedSessionIdRef.current,
    }),
    [],
  );

  const serverPendingFor = useCallback(
    (sid: string): { id: string; rev: number; status: "pending_projection" | "legacy" } | null => {
      const pending = detailPendingRef.current;
      if (!sid || !pending || pending.sessionId !== sid) return null;
      return { id: pending.turnId, rev: pending.rev, status: pending.status };
    },
    [],
  );

  const pendingDescriptorFor = useCallback(
    (sid: string): { id: string; rev: number; status: "pending_projection" | "legacy" } | null => {
      if (!sid) return null;
      const server = serverPendingFor(sid);
      if (server) return server;
      const local = pendingFor(sid);
      if (!local) return null;
      return { id: local.id, rev: local.rev, status: "pending_projection" };
    },
    [pendingFor, serverPendingFor],
  );

  const isNavigationDivergent = useCallback(
    () =>
      detailLoadingRef.current ||
      intendedSessionIdRef.current !== (activeSessionRef.current?.id ?? null),
    [],
  );

  const isCurrentTurn = useCallback(
    (
      key: string,
      epoch: number,
      sid: string,
      rev: number,
      selectionSeq: number,
      turnId: string,
    ): boolean => {
      if (!key || !sid || !turnId) return false;
      if (activeKeyRef.current !== key) return false;
      if (epochRef.current !== epoch) return false;
      if (detailLoadingRef.current) return false;
      if (selectionSeqRef.current !== selectionSeq) return false;
      if (intendedSessionIdRef.current !== sid) return false;
      const active = activeSessionRef.current;
      if (!active || active.id !== sid || active.rev !== rev) return false;
      if (isNavigationDivergent()) return false;
      return pendingFor(sid)?.id === turnId;
    },
    [isNavigationDivergent, pendingFor],
  );

  const reset = useCallback(() => {
    epochRef.current++;
    selectionSeqRef.current++;
    intendedSessionIdRef.current = null;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailTargetIdRef.current = null;
    detailLoadingRef.current = false;
    setSessions([]);
    activeSessionRef.current = null;
    deletedActiveSidRef.current = null;
    setActiveSession(null);
    setLoadedMessages(null);
    updateDetailPending(null);
    setLoading(false);
    setDetailLoading(false);
    setError("");
    setMutating(false);
  }, [updateDetailPending]);

  useEffect(() => {
    const previous = previousActiveKeyRef.current;
    if (previous && previous !== activeKey) {
      const previousUser = previous.split(":")[0];
      const nextUser = activeKey.split(":")[0];
      if (!activeKey || previousUser !== nextUser) clearAllPending();
    }
    previousActiveKeyRef.current = activeKey;
    reset();
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, [activeKey, clearAllPending, reset]);

  const openSession = useCallback(
    async (sid: string) => {
      const key = activeKeyRef.current;
      if (!key || !sid) return false;
      const epoch = epochRef.current;
      selectionSeqRef.current++;
      intendedSessionIdRef.current = sid;
      const seq = ++detailSeqRef.current;
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;
      detailTargetIdRef.current = sid;
      detailLoadingRef.current = true;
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
        activeSessionRef.current = detail.session;
        deletedActiveSidRef.current = null;
        setActiveSession(detail.session);
        setSessions((prev) => {
          const rest = prev.filter((s) => s.id !== detail.session.id);
          return [detail.session, ...rest].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        });
        setLoadedMessages({ sessionId: detail.session.id, items: detail.messages, seq });
        const pendingTurn = detail.pending_turn;
        updateDetailPending(
          pendingTurn
            ? {
                sessionId: detail.session.id,
                turnId: pendingTurn.turn_id,
                rev: pendingTurn.expected_session_rev,
                status: pendingTurn.status,
              }
            : null,
        );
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
          if (activeSessionRef.current?.id === sid) activeSessionRef.current = null;
          setActiveSession((cur) => (cur?.id === sid ? null : cur));
          updateDetailPending((cur) => (cur?.sessionId === sid ? null : cur));
          if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
            writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
          }
          setError("expired");
        } else {
          setError("unavailable");
        }
        intendedSessionIdRef.current = activeSessionRef.current?.id ?? null;
        if (!activeSessionRef.current && deletedActiveSidRef.current) {
          deletedActiveSidRef.current = null;
          setTranscriptResetVersion((version) => version + 1);
        }
        return false;
      } finally {
        if (epoch === epochRef.current && seq === detailSeqRef.current) {
          detailAbortRef.current = null;
          detailTargetIdRef.current = null;
          detailLoadingRef.current = false;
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
        activeSessionRef.current = created;
        deletedActiveSidRef.current = null;
        setActiveSession(created);
        selectionSeqRef.current++;
        intendedSessionIdRef.current = created.id;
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
        if (activeSessionRef.current?.id === updated.id) activeSessionRef.current = updated;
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
        const wasActive = activeSessionRef.current?.id === sid;
        setSessions((prev) => prev.filter((s) => s.id !== sid));
        if (wasActive) {
          activeSessionRef.current = null;
          if (detailLoadingRef.current || intendedSessionIdRef.current !== sid) {
            deletedActiveSidRef.current = sid;
          }
        }
        setActiveSession((cur) => (cur?.id === sid ? null : cur));
        setLoadedMessages((cur) => (cur?.sessionId === sid ? null : cur));
        clearPending(sid);
        if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
          writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
        }
        const cancellingDetail = detailTargetIdRef.current === sid;
        if (cancellingDetail) {
          detailSeqRef.current++;
          detailAbortRef.current?.abort();
          detailAbortRef.current = null;
          detailTargetIdRef.current = null;
          detailLoadingRef.current = false;
          setDetailLoading(false);
        }
        const otherDetailPending =
          detailTargetIdRef.current !== null && detailTargetIdRef.current !== sid;
        if (
          (wasActive && !otherDetailPending) ||
          (cancellingDetail &&
            activeSessionRef.current === null &&
            deletedActiveSidRef.current !== null)
        ) {
          deletedActiveSidRef.current = null;
          setTranscriptResetVersion((version) => version + 1);
        }
        if (intendedSessionIdRef.current === sid) {
          selectionSeqRef.current++;
          intendedSessionIdRef.current = activeSessionRef.current?.id ?? null;
        }
        return true;
      } catch (err) {
        if (epoch !== epochRef.current) return false;
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        if (status === 404) {
          const wasActive = activeSessionRef.current?.id === sid;
          setSessions((prev) => prev.filter((s) => s.id !== sid));
          if (wasActive) {
            activeSessionRef.current = null;
            if (detailLoadingRef.current || intendedSessionIdRef.current !== sid) {
              deletedActiveSidRef.current = sid;
            }
          }
          setActiveSession((cur) => (cur?.id === sid ? null : cur));
          setLoadedMessages((cur) => (cur?.sessionId === sid ? null : cur));
          clearPending(sid);
          if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
            writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
          }
          const cancellingDetail = detailTargetIdRef.current === sid;
          if (cancellingDetail) {
            detailSeqRef.current++;
            detailAbortRef.current?.abort();
            detailAbortRef.current = null;
            detailTargetIdRef.current = null;
            detailLoadingRef.current = false;
            setDetailLoading(false);
          }
          const otherDetailPending =
            detailTargetIdRef.current !== null && detailTargetIdRef.current !== sid;
          if (
            (wasActive && !otherDetailPending) ||
            (cancellingDetail &&
              activeSessionRef.current === null &&
              deletedActiveSidRef.current !== null)
          ) {
            deletedActiveSidRef.current = null;
            setTranscriptResetVersion((version) => version + 1);
          }
          if (intendedSessionIdRef.current === sid) {
            selectionSeqRef.current++;
            intendedSessionIdRef.current = activeSessionRef.current?.id ?? null;
          }
          setError("expired");
          return true;
        }
        setError("unavailable");
        return false;
      } finally {
        if (epoch === epochRef.current) setMutating(false);
      }
    },
    [api, clearPending],
  );

  const commitMeta = useCallback((meta: ChatSessionMeta) => {
    activeSessionRef.current = meta;
    setActiveSession(meta);
    setSessions((prev) =>
      [meta, ...prev.filter((s) => s.id !== meta.id)].sort((a, b) =>
        b.updated_at.localeCompare(a.updated_at),
      ),
    );
    writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, meta.id);
  }, []);

  const invalidateVisibleSession = useCallback((sid: string, opts?: { forget?: boolean }) => {
    if (!sid) return;
    const fallback = i18n.t("agent.previousChat", { lng: currentLanguage() }) || "Previous chat";
    const active = activeSessionRef.current;
    detailSeqRef.current++;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailTargetIdRef.current = null;
    detailLoadingRef.current = false;
    setDetailLoading(false);
    setLoadedMessages((cur) => (cur?.sessionId === sid ? null : cur));
    if (opts?.forget) {
      setSessions((prev) => prev.filter((s) => s.id !== sid));
      if (active?.id === sid) {
        activeSessionRef.current = null;
        setActiveSession((cur) => (cur?.id === sid ? null : cur));
        if (readStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId) === sid) {
          writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
        }
      } else {
        setActiveSession((cur) => (cur?.id === sid ? { ...cur, title: fallback } : cur));
      }
      if (intendedSessionIdRef.current === sid) {
        selectionSeqRef.current++;
        intendedSessionIdRef.current = activeSessionRef.current?.id ?? null;
      }
      return;
    }
    if (active?.id === sid) {
      activeSessionRef.current = { ...active, title: fallback };
      setActiveSession((cur) => (cur?.id === sid ? { ...cur, title: fallback } : cur));
    }
    setSessions((prev) =>
      prev.map((session) => (session.id === sid ? { ...session, title: fallback } : session)),
    );
  }, []);

  const startNewDraft = useCallback(() => {
    selectionSeqRef.current++;
    intendedSessionIdRef.current = null;
    detailSeqRef.current++;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailTargetIdRef.current = null;
    activeSessionRef.current = null;
    deletedActiveSidRef.current = null;
    setActiveSession(null);
    setLoadedMessages(null);
    updateDetailPending(null);
    detailLoadingRef.current = false;
    setDetailLoading(false);
    setError("");
    writeStoredSid(ctxRef.current.userId, ctxRef.current.workspaceId, null);
  }, [updateDetailPending]);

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
    pendingVersion,
    transcriptResetVersion,
    pendingFor,
    serverPendingFor,
    pendingDescriptorFor,
    isNavigationDivergent,
    isCurrentTurn,
    invalidateVisibleSession,
    rememberPending,
    clearPending,
    clearAllPending,
    getContext,
    getSelection,
  };
}
