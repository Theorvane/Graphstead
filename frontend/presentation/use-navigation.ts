import { useCallback, useEffect, useRef, useState } from "react";
import type {
  NavigationPatch,
  NavigationPreferences,
  SectionId,
  WikiClient,
} from "../contracts/wiki";
import {
  applyNavigationPatch,
  defaultNavigationPreferences,
  moveSection,
  toggleFavoriteIds,
  toggleSectionFlag,
  validateNavigationPreferences,
} from "../domain/navigation";
import { errorMessage } from "./events";
import { accessFailure } from "./note-navigation";

export type NavigationStatus = "idle" | "loading" | "ready" | "error";

type PatchBody = Omit<NavigationPatch, "expected_rev">;

interface QueuedOp {
  id: number;
  build: (base: NavigationPreferences) => PatchBody | null;
  explicit: boolean;
  isVisit: boolean;
  visitId?: string;
  onResult?: (ok: boolean, error?: unknown) => void;
}

export function useNavigation({
  api,
  authenticated,
  userId,
  workspaceId,
  workspaceRole,
  clearEpoch,
  onAccessLost,
}: {
  api: WikiClient;
  authenticated: boolean;
  userId: string;
  workspaceId: string | null;
  workspaceRole: "owner" | "editor" | "viewer" | null;
  clearEpoch: number;
  onAccessLost?: () => void;
}) {
  const activeKey =
    authenticated && userId && workspaceId && workspaceRole
      ? `${userId}:${workspaceId}:${workspaceRole}:${clearEpoch}`
      : "";

  const [state, setState] = useState<{
    key: string;
    status: NavigationStatus;
    confirmed: NavigationPreferences;
    projected: NavigationPreferences;
  }>({
    key: "",
    status: "idle",
    confirmed: defaultNavigationPreferences(),
    projected: defaultNavigationPreferences(),
  });

  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;
  const wsRef = useRef(workspaceId);
  wsRef.current = workspaceId;

  const confirmedRef = useRef(state.confirmed);
  const inFlightRef = useRef<QueuedOp | null>(null);
  const queueRef = useRef<QueuedOp[]>([]);
  const flushingKeyRef = useRef<string>("");
  const opSeqRef = useRef(0);
  const pendingVisitsRef = useRef<string[]>([]);
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const statusRef = useRef<NavigationStatus>("idle");

  const isCurrent = useCallback((key: string) => key !== "" && key === activeKeyRef.current, []);

  const computeProjected = useCallback((base: NavigationPreferences): NavigationPreferences => {
    let next = base;
    if (inFlightRef.current) {
      const p = inFlightRef.current.build(next);
      if (p) next = applyNavigationPatch(next, p);
    }
    for (const op of queueRef.current) {
      const p = op.build(next);
      if (p) next = applyNavigationPatch(next, p);
    }
    return next;
  }, []);

  const applyProjected = useCallback(
    (key: string, base: NavigationPreferences) => {
      if (!isCurrent(key)) return;
      const projected = computeProjected(base);
      setState((prev) => ({
        key,
        status: prev.key === key ? prev.status : statusRef.current,
        confirmed: base,
        projected,
      }));
    },
    [computeProjected, isCurrent],
  );

  const flushQueue = useCallback(
    async (key: string, wsId: string) => {
      if (flushingKeyRef.current === key || !isCurrent(key)) return;
      flushingKeyRef.current = key;
      try {
        while (queueRef.current.length > 0 && isCurrent(key)) {
          const op = queueRef.current.shift()!;
          const patch = op.build(confirmedRef.current);
          if (!patch) {
            op.onResult?.(true);
            continue;
          }
          inFlightRef.current = op;
          const expectedRev = confirmedRef.current.rev;
          try {
            const raw = await api<unknown>("/workspace/me/navigation", {
              method: "PUT",
              headers: { "X-Workspace-Id": wsId },
              body: { expected_rev: expectedRev, ...patch },
            });
            if (!isCurrent(key)) return;
            const valid = validateNavigationPreferences(raw);
            if (!valid) throw new Error("invalid_navigation");
            confirmedRef.current = valid;
            if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
            applyProjected(key, valid);
            op.onResult?.(true);
          } catch (err) {
            if (!isCurrent(key)) return;
            const status =
              err && typeof err === "object" && "status" in err
                ? (err as { status?: number }).status
                : 0;
            const code = errorMessage(err);
            if (accessFailure(err)) {
              if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
              queueRef.current = [];
              statusRef.current = "error";
              setState({
                key,
                status: "error",
                confirmed: confirmedRef.current,
                projected: confirmedRef.current,
              });
              onAccessLostRef.current?.();
              return;
            }
            if (status === 409 && code === "navigation_stale") {
              try {
                const rawFresh = await api<unknown>("/workspace/me/navigation", {
                  headers: { "X-Workspace-Id": wsId },
                });
                if (!isCurrent(key)) return;
                const fresh = validateNavigationPreferences(rawFresh);
                if (fresh) {
                  confirmedRef.current = fresh;
                  if (op.explicit) {
                    const rebasedPatch = op.build(fresh);
                    if (!rebasedPatch) {
                      if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
                      applyProjected(key, fresh);
                      op.onResult?.(true);
                      continue;
                    }
                    const retryRaw = await api<unknown>("/workspace/me/navigation", {
                      method: "PUT",
                      headers: { "X-Workspace-Id": wsId },
                      body: { expected_rev: fresh.rev, ...rebasedPatch },
                    });
                    if (!isCurrent(key)) return;
                    const retried = validateNavigationPreferences(retryRaw);
                    if (retried) {
                      confirmedRef.current = retried;
                      if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
                      applyProjected(key, retried);
                      op.onResult?.(true);
                      continue;
                    }
                  } else {
                    // Drop stale passive visits so they never resurrect cleared history.
                    if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
                    applyProjected(key, fresh);
                    op.onResult?.(false, err);
                    continue;
                  }
                }
              } catch {
                // Fall through to rollback below.
              }
            }
            if (!isCurrent(key)) return;
            if (inFlightRef.current?.id === op.id) inFlightRef.current = null;
            applyProjected(key, confirmedRef.current);
            op.onResult?.(false, err);
          }
        }
      } finally {
        if (flushingKeyRef.current === key) {
          flushingKeyRef.current = "";
        }
        // Only clear our own in-flight op; a new workspace may already own it.
        if (!isCurrent(key)) return;
        if (queueRef.current.length > 0 && wsRef.current) {
          void flushQueue(key, wsRef.current);
        }
      }
    },
    [api, applyProjected, isCurrent],
  );

  const enqueueOp = useCallback(
    (
      build: (base: NavigationPreferences) => PatchBody | null,
      options: {
        explicit: boolean;
        isVisit?: boolean;
        visitId?: string;
        cancelsVisits?: boolean;
        onResult?: (ok: boolean, error?: unknown) => void;
      },
    ) => {
      const key = activeKeyRef.current;
      const wsId = wsRef.current;
      if (!key || !wsId || statusRef.current !== "ready") return;
      if (options.cancelsVisits) {
        // Only cancel WAITING passive visits; never touch the in-flight op.
        queueRef.current = queueRef.current.filter((item) => !item.isVisit);
        pendingVisitsRef.current = [];
      }
      if (options.isVisit && options.visitId) {
        const last = queueRef.current[queueRef.current.length - 1];
        if (last?.isVisit && last.visitId === options.visitId) return;
      }
      const op: QueuedOp = {
        id: ++opSeqRef.current,
        build,
        explicit: options.explicit,
        isVisit: Boolean(options.isVisit),
        visitId: options.visitId,
        onResult: options.onResult,
      };
      queueRef.current.push(op);
      applyProjected(key, confirmedRef.current);
      void flushQueue(key, wsId);
    },
    [applyProjected, flushQueue],
  );

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const key = activeKeyRef.current;
    const wsId = wsRef.current;
    if (!key || !wsId) {
      statusRef.current = "idle";
      confirmedRef.current = defaultNavigationPreferences();
      inFlightRef.current = null;
      queueRef.current = [];
      pendingVisitsRef.current = [];
      setState((prev) =>
        prev.key === "" && prev.status === "idle"
          ? prev
          : {
              key: "",
              status: "idle",
              confirmed: defaultNavigationPreferences(),
              projected: defaultNavigationPreferences(),
            },
      );
      return;
    }
    const seq = ++loadSeqRef.current;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    statusRef.current = "loading";
    setState((prev) => ({
      key,
      status: "loading",
      confirmed: prev.key === key ? prev.confirmed : defaultNavigationPreferences(),
      projected: prev.key === key ? prev.projected : defaultNavigationPreferences(),
    }));
    try {
      const raw = await api<unknown>("/workspace/me/navigation", {
        signal: ctrl.signal,
        headers: { "X-Workspace-Id": wsId },
      });
      if (seq !== loadSeqRef.current || ctrl.signal.aborted || !isCurrent(key)) return;
      const valid = validateNavigationPreferences(raw);
      if (!valid) throw new Error("invalid_navigation");
      confirmedRef.current = valid;
      statusRef.current = "ready";
      const projected = computeProjected(valid);
      setState({
        key,
        status: "ready",
        confirmed: valid,
        projected,
      });
      if (pendingVisitsRef.current.length > 0 && valid.recent_enabled) {
        const queued = pendingVisitsRef.current.splice(0);
        for (const vid of queued) {
          enqueueOp(() => ({ visit_note_id: vid }), {
            explicit: false,
            isVisit: true,
            visitId: vid,
          });
        }
      } else {
        pendingVisitsRef.current = [];
      }
    } catch (err) {
      if (seq !== loadSeqRef.current || ctrl.signal.aborted || !isCurrent(key)) return;
      if (accessFailure(err)) {
        statusRef.current = "error";
        setState({
          key,
          status: "error",
          confirmed: defaultNavigationPreferences(),
          projected: defaultNavigationPreferences(),
        });
        onAccessLostRef.current?.();
        return;
      }
      statusRef.current = "error";
      setState({
        key,
        status: "error",
        confirmed: defaultNavigationPreferences(),
        projected: defaultNavigationPreferences(),
      });
    }
  }, [api, computeProjected, enqueueOp, isCurrent]);

  useEffect(() => {
    inFlightRef.current = null;
    queueRef.current = [];
    pendingVisitsRef.current = [];
    void load();
    return () => {
      abortRef.current?.abort();
    };
  }, [activeKey, load]);

  useEffect(() => {
    if (!activeKey) return;
    const onFocus = () => {
      if (
        !document.hidden &&
        !inFlightRef.current &&
        queueRef.current.length === 0 &&
        statusRef.current !== "error"
      ) {
        void load();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [activeKey, load]);

  const currentPrefs = state.key === activeKey ? state.projected : defaultNavigationPreferences();
  const currentStatus: NavigationStatus = !activeKey
    ? "idle"
    : state.key === activeKey
      ? state.status
      : "loading";

  const setFavorite = useCallback(
    (noteId: string, desired: boolean, onResult?: (ok: boolean, error?: unknown) => void) => {
      enqueueOp(
        (base) => {
          const nextIds = toggleFavoriteIds(base.pinned_note_ids, noteId, desired);
          if (
            nextIds.length === base.pinned_note_ids.length &&
            nextIds.every((v, i) => v === base.pinned_note_ids[i])
          ) {
            return null;
          }
          return { pinned_note_ids: nextIds };
        },
        { explicit: true, onResult },
      );
    },
    [enqueueOp],
  );

  const visit = useCallback(
    (noteId: string) => {
      if (!activeKeyRef.current) return;
      if (statusRef.current !== "ready") {
        if (!pendingVisitsRef.current.includes(noteId)) {
          pendingVisitsRef.current = [...pendingVisitsRef.current.slice(-4), noteId];
        }
        return;
      }
      if (!confirmedRef.current.recent_enabled) return;
      enqueueOp((base) => (base.recent_enabled ? { visit_note_id: noteId } : null), {
        explicit: false,
        isVisit: true,
        visitId: noteId,
      });
    },
    [enqueueOp],
  );

  const setSectionCollapsed = useCallback(
    (sectionId: SectionId, collapsed: boolean) => {
      enqueueOp(
        (base) => {
          if (base.section_collapsed.includes(sectionId) === collapsed) return null;
          return { section_collapsed: toggleSectionFlag(base.section_collapsed, sectionId) };
        },
        { explicit: true },
      );
    },
    [enqueueOp],
  );

  const setSectionHidden = useCallback(
    (sectionId: SectionId, hidden: boolean) => {
      enqueueOp(
        (base) => {
          if (base.section_hidden.includes(sectionId) === hidden) return null;
          return { section_hidden: toggleSectionFlag(base.section_hidden, sectionId) };
        },
        { explicit: true },
      );
    },
    [enqueueOp],
  );

  const reorderSection = useCallback(
    (sectionId: SectionId, delta: -1 | 1) => {
      enqueueOp(
        (base) => {
          const next = moveSection(base.section_order, sectionId, delta);
          if (next.every((v, i) => v === base.section_order[i])) return null;
          return { section_order: next };
        },
        { explicit: true },
      );
    },
    [enqueueOp],
  );

  const restoreLayoutDefaults = useCallback(() => {
    const def = defaultNavigationPreferences();
    enqueueOp(
      () => ({
        section_order: def.section_order,
        section_collapsed: [],
        section_hidden: [],
      }),
      { explicit: true },
    );
  }, [enqueueOp]);

  const setRecentEnabled = useCallback(
    (enabled: boolean) => {
      enqueueOp(() => ({ recent_enabled: enabled }), {
        explicit: true,
        cancelsVisits: !enabled,
      });
    },
    [enqueueOp],
  );

  const clearRecent = useCallback(
    (onResult?: (ok: boolean, error?: unknown) => void) => {
      enqueueOp(() => ({ clear_recent: true }), {
        explicit: true,
        cancelsVisits: true,
        onResult,
      });
    },
    [enqueueOp],
  );

  const setLanding = useCallback(
    (noteId: string | null, onResult?: (ok: boolean, error?: unknown) => void) => {
      enqueueOp(() => ({ landing_note_id: noteId }), { explicit: true, onResult });
    },
    [enqueueOp],
  );

  const reset = useCallback(() => {
    abortRef.current?.abort();
    inFlightRef.current = null;
    queueRef.current = [];
    pendingVisitsRef.current = [];
    statusRef.current = "idle";
    confirmedRef.current = defaultNavigationPreferences();
    setState({
      key: "",
      status: "idle",
      confirmed: defaultNavigationPreferences(),
      projected: defaultNavigationPreferences(),
    });
  }, []);

  return {
    status: currentStatus,
    prefs: currentPrefs,
    retry: load,
    reset,
    setFavorite,
    visit,
    setSectionCollapsed,
    setSectionHidden,
    reorderSection,
    restoreLayoutDefaults,
    setRecentEnabled,
    clearRecent,
    setLanding,
  };
}
