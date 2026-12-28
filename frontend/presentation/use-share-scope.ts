import { useCallback, useEffect, useRef, useState } from "react";
import type { WikiClient } from "../contracts/wiki";
import {
  loadingShareSummary,
  summarizeNonAdminScope,
  summarizeOwnerScope,
  unknownShareSummary,
  validateNoteShares,
  validatePermissions,
  validateShareLinks,
  workspaceOnlyShareSummary,
  type ShareScopeSummary,
} from "../domain/share-scope";

interface ScopeEntry {
  key: string;
  summary: ShareScopeSummary;
}

export function useShareScope({
  api,
  authenticated,
  sessionIdentity,
  workspaceId,
  workspaceRole,
  noteId,
  noteWorkspaceId,
  refreshKey,
}: {
  api: WikiClient;
  authenticated: boolean;
  sessionIdentity: string;
  workspaceId: string | null;
  workspaceRole: "owner" | "editor" | "viewer" | null;
  noteId: string | null;
  noteWorkspaceId?: string;
  refreshKey: number;
}): { summary: ShareScopeSummary; refresh: () => void } {
  const activeKey =
    authenticated && workspaceId && noteId
      ? `${sessionIdentity}:${workspaceId}:${workspaceRole ?? "none"}:${noteId}:${noteWorkspaceId ?? ""}:${refreshKey}`
      : "";

  const [entry, setEntry] = useState<ScopeEntry>({
    key: "",
    summary: noteId ? loadingShareSummary() : workspaceOnlyShareSummary(),
  });
  const [manualTick, setManualTick] = useState(0);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);

  const refresh = useCallback(() => {
    setManualTick((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    abortRef.current?.abort();
    const seq = ++seqRef.current;

    if (!authenticated || !workspaceId || !noteId) {
      setEntry({
        key: "",
        summary: noteId ? unknownShareSummary() : workspaceOnlyShareSummary(),
      });
      return;
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const headers = { "X-Workspace-Id": workspaceId };
    setEntry({ key: activeKey, summary: loadingShareSummary() });

    const run = async () => {
      try {
        const rawPerm = await api<unknown>(`/notes/${encodeURIComponent(noteId)}/permissions`, {
          signal: ctrl.signal,
          headers,
        });
        if (seq !== seqRef.current) return;
        const perms = validatePermissions(rawPerm, noteId);
        if (!perms) {
          setEntry({ key: activeKey, summary: unknownShareSummary() });
          return;
        }
        const foreignNote = Boolean(noteWorkspaceId && noteWorkspaceId !== workspaceId);
        if (!perms.admin || foreignNote || workspaceRole !== "owner") {
          setEntry({ key: activeKey, summary: summarizeNonAdminScope(perms) });
          return;
        }

        const [rawShares, rawNoteLinks, rawWsLinks] = await Promise.all([
          api<unknown>(`/notes/${encodeURIComponent(noteId)}/shares`, {
            signal: ctrl.signal,
            headers,
          }),
          api<unknown>(`/notes/${encodeURIComponent(noteId)}/share-links`, {
            signal: ctrl.signal,
            headers,
          }),
          api<unknown>("/workspace/share-links", {
            signal: ctrl.signal,
            headers,
          }),
        ]);
        if (seq !== seqRef.current) return;

        const nowMs = Date.now();
        const shares = validateNoteShares(rawShares);
        const noteLinks = validateShareLinks(rawNoteLinks, "note", workspaceId, noteId, nowMs);
        const wsLinks = validateShareLinks(rawWsLinks, "workspace", workspaceId, null, nowMs);
        if (!shares || !noteLinks || !wsLinks) {
          setEntry({ key: activeKey, summary: unknownShareSummary() });
          return;
        }

        const soonest =
          noteLinks.soonestExpiryMs !== null && wsLinks.soonestExpiryMs !== null
            ? Math.min(noteLinks.soonestExpiryMs, wsLinks.soonestExpiryMs)
            : (noteLinks.soonestExpiryMs ?? wsLinks.soonestExpiryMs);

        setEntry({
          key: activeKey,
          summary: summarizeOwnerScope(perms, shares, noteLinks.links, wsLinks.links, soonest),
        });

        if (soonest !== null) {
          const delay = Math.max(1000, Math.min(soonest - nowMs + 250, 2_147_483_000));
          timerRef.current = window.setTimeout(() => {
            if (seq === seqRef.current) setManualTick((prev) => prev + 1);
          }, delay);
        }
      } catch {
        if (ctrl.signal.aborted || seq !== seqRef.current) return;
        setEntry({ key: activeKey, summary: unknownShareSummary() });
      }
    };

    void run();
    return () => {
      abortRef.current?.abort();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [
    api,
    authenticated,
    workspaceId,
    workspaceRole,
    noteId,
    noteWorkspaceId,
    activeKey,
    manualTick,
  ]);

  useEffect(() => {
    if (!authenticated || !noteId) return;
    const onVisible = () => {
      if (!document.hidden) setManualTick((prev) => prev + 1);
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authenticated, noteId]);

  if (!noteId) return { summary: workspaceOnlyShareSummary(), refresh };
  if (!authenticated || !workspaceId) return { summary: unknownShareSummary(), refresh };
  if (entry.key !== activeKey) return { summary: loadingShareSummary(), refresh };
  return { summary: entry.summary, refresh };
}
