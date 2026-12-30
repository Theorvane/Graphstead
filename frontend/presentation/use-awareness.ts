import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AwarenessConnectionStatus,
  type AwarenessParticipant,
  type AwarenessSelection,
  isCanonicalAwarenessUuid,
  validateAwarenessDisplayName,
  validateAwarenessSelection,
} from "../contracts/awareness";
import type { AwarenessSettings, WikiClient } from "../contracts/wiki";
import { type AwarenessSocketClient, connectAwareness } from "../adapters/web/awareness-socket";

export const AWARENESS_PREFERENCE_CHANNEL = "graphstead-awareness-preference-v1";
const PREFERENCE_MESSAGE = { type: "awareness_preference_changed" } as const;
const EMPTY_PARTICIPANTS: readonly AwarenessParticipant[] = Object.freeze([]);

interface AwarenessViewState {
  readonly key: string;
  readonly status: AwarenessConnectionStatus;
  readonly participants: readonly AwarenessParticipant[];
  readonly epoch: string | null;
  readonly seq: number;
}

function emptyViewState(key: string): AwarenessViewState {
  return { key, status: "disabled", participants: EMPTY_PARTICIPANTS, epoch: null, seq: 0 };
}

function postPreferenceInvalidation(channel?: BroadcastChannel | null): void {
  try {
    if (channel) {
      channel.postMessage(PREFERENCE_MESSAGE);
      return;
    }
    if (typeof BroadcastChannel === "undefined") return;
    const sender = new BroadcastChannel(AWARENESS_PREFERENCE_CHANNEL);
    sender.postMessage(PREFERENCE_MESSAGE);
    sender.close();
  } catch {
    // Best effort; the receiving tab always re-reads settings authoritatively.
  }
}

/** Preference-only cross-tab invalidation: never includes names or settings. */
export function broadcastAwarenessPreferenceChanged(): void {
  postPreferenceInvalidation(null);
}

function parseAwarenessSettings(value: unknown): AwarenessSettings | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.deployment_enabled !== "boolean" ||
    typeof raw.opt_out !== "boolean" ||
    raw.scope !== "editors_only"
  )
    return null;
  return {
    deployment_enabled: raw.deployment_enabled,
    opt_out: raw.opt_out,
    scope: "editors_only",
  };
}

function settingsAllowAwareness(settings: AwarenessSettings | null): boolean {
  return settings !== null && settings.deployment_enabled === true && settings.opt_out === false;
}

function isPreferenceInvalidation(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  return (
    keys.length === 1 && (value as Record<string, unknown>).type === "awareness_preference_changed"
  );
}

export interface UseAwarenessOptions {
  readonly api: WikiClient;
  readonly authenticated?: boolean;
  readonly sessionIdentity: string;
  readonly workspaceId: string | null;
  readonly noteId: string | null;
  readonly role: "owner" | "editor" | "viewer" | "none" | null;
  readonly writable: boolean;
  /** Caller-provided chosen profile display name. Never derived from email/login. */
  readonly displayName?: string | null;
  /** Caller-provided relative selection; absolute DOM offsets are never sent. */
  readonly selection?: AwarenessSelection | null;
  readonly refreshKey?: number;
  readonly allowInsecureLoopback?: boolean;
  /** Optional workspace-owned settings snapshot. When provided (including null),
   * the hook follows this authoritative state instead of fetching settings itself. */
  readonly settings?: AwarenessSettings | null;
  /** Re-reads shared settings before every reconnect; used with `settings`. */
  readonly reloadSettings?: () => Promise<AwarenessSettings | null>;
}

export interface UseAwarenessResult {
  readonly status: AwarenessConnectionStatus;
  readonly participants: readonly AwarenessParticipant[];
  readonly epoch: string | null;
  readonly seq: number;
  readonly refresh: () => void;
}

/** Ephemeral awareness hook. Requires deployment ON, opt-out OFF and a writable
 * editor/owner; failure or malformed settings fail closed and wipe immediately.
 * Returned state is scoped to the current session/workspace/note/eligibility key.
 */
export function useAwareness(options: UseAwarenessOptions): UseAwarenessResult {
  const {
    api,
    authenticated = true,
    sessionIdentity,
    workspaceId,
    noteId,
    role,
    writable,
    displayName = null,
    selection = null,
    refreshKey = 0,
    allowInsecureLoopback = false,
  } = options;

  const [viewState, setViewState] = useState<AwarenessViewState>(() => emptyViewState(""));
  const [refreshTick, setRefreshTick] = useState(0);

  const socketRef = useRef<AwarenessSocketClient | null>(null);
  const checkSettingsRef = useRef<(() => void) | null>(null);
  const controlled = options.settings !== undefined;
  const sharedSettings = controlled ? (options.settings ?? null) : null;
  const sharedAllowed = controlled && settingsAllowAwareness(sharedSettings);
  const reloadSettingsRef = useRef(options.reloadSettings);
  reloadSettingsRef.current = options.reloadSettings;
  const sharedAllowedRef = useRef(true);
  sharedAllowedRef.current = controlled ? sharedAllowed : true;

  const chosenDisplayName = useMemo(() => validateAwarenessDisplayName(displayName), [displayName]);
  const chosenSelection = useMemo(() => validateAwarenessSelection(selection), [selection]);
  const displayNameRef = useRef(chosenDisplayName);
  displayNameRef.current = chosenDisplayName;
  const selectionRef = useRef(chosenSelection);
  selectionRef.current = chosenSelection;

  const refresh = useCallback(() => {
    setRefreshTick((value) => value + 1);
  }, []);

  const eligible =
    authenticated === true &&
    sessionIdentity.length > 0 &&
    isCanonicalAwarenessUuid(workspaceId) &&
    isCanonicalAwarenessUuid(noteId) &&
    (role === "owner" || role === "editor") &&
    writable === true;
  const scopeKey = JSON.stringify([
    eligible,
    authenticated,
    sessionIdentity,
    workspaceId,
    noteId,
    role,
    writable,
  ]);
  const currentView = viewState.key === scopeKey ? viewState : emptyViewState(scopeKey);

  useEffect(() => {
    let disposed = false;
    let requestSeq = 0;
    let trackingSocket: AwarenessSocketClient | null = null;

    const wipeState = (): void => {
      setViewState((previous) => (previous.key === scopeKey ? emptyViewState(scopeKey) : previous));
    };

    const stopSocket = (mode: "leave" | "invalidate"): void => {
      const current = socketRef.current;
      socketRef.current = null;
      trackingSocket = null;
      if (!current) return;
      if (mode === "leave") current.leave();
      else current.invalidate();
    };

    const resetDisabled = (): void => {
      stopSocket("invalidate");
      wipeState();
    };

    if (!eligible || workspaceId === null || noteId === null) {
      resetDisabled();
      checkSettingsRef.current = null;
      return () => {
        disposed = true;
        requestSeq++;
        stopSocket("invalidate");
        wipeState();
      };
    }

    const workspace = workspaceId;
    const note = noteId;

    const connectSocket = (): void => {
      const existing = socketRef.current;
      if (existing) {
        existing.setDisplayName(displayNameRef.current);
        existing.setSelection(selectionRef.current);
        return;
      }
      let socket: AwarenessSocketClient;
      try {
        socket = connectAwareness({
          workspace,
          note,
          displayName: displayNameRef.current,
          selection: selectionRef.current,
          allowInsecureLoopback,
          refreshSettings: async () => {
            if (disposed || socketRef.current === null || socketRef.current !== trackingSocket)
              return false;
            if (controlled) {
              const reload = reloadSettingsRef.current;
              const next = reload ? await reload() : null;
              if (disposed || socketRef.current !== trackingSocket) return false;
              return settingsAllowAwareness(next);
            }
            const nextRaw = await api("/settings/awareness");
            if (disposed || socketRef.current !== trackingSocket) return false;
            return settingsAllowAwareness(parseAwarenessSettings(nextRaw));
          },
          onStatus: (next) => {
            if (disposed || trackingSocket === null || socketRef.current !== trackingSocket) return;
            if (next === "disabled") {
              const activeSocket = trackingSocket;
              socketRef.current = null;
              trackingSocket = null;
              activeSocket.invalidate();
              setViewState(emptyViewState(scopeKey));
              return;
            }
            const activeSocket = trackingSocket;
            setViewState((previous) => {
              const base = previous.key === scopeKey ? previous : emptyViewState(scopeKey);
              return {
                ...base,
                key: scopeKey,
                status: next,
                participants: next === "disconnected" ? EMPTY_PARTICIPANTS : base.participants,
                epoch: activeSocket.epoch,
                seq: activeSocket.seq,
              };
            });
          },
          onParticipants: (next) => {
            if (disposed || trackingSocket === null || socketRef.current !== trackingSocket) return;
            const activeSocket = trackingSocket;
            setViewState((previous) => {
              const base = previous.key === scopeKey ? previous : emptyViewState(scopeKey);
              return {
                ...base,
                key: scopeKey,
                participants: next,
                epoch: activeSocket.epoch,
                seq: activeSocket.seq,
              };
            });
          },
        });
      } catch {
        if (disposed) return;
        resetDisabled();
        return;
      }
      if (disposed) {
        socket.invalidate();
        return;
      }
      trackingSocket = socket;
      socketRef.current = socket;
      setViewState({
        key: scopeKey,
        status: socket.status,
        participants: socket.participants,
        epoch: socket.epoch,
        seq: socket.seq,
      });
    };

    const checkSettings = async (): Promise<void> => {
      const currentRequest = ++requestSeq;
      if (controlled) {
        if (disposed || currentRequest !== requestSeq) return;
        if (!sharedAllowed) {
          resetDisabled();
          return;
        }
        connectSocket();
        return;
      }
      let raw: unknown;
      try {
        raw = await api("/settings/awareness");
      } catch {
        if (disposed || currentRequest !== requestSeq) return;
        resetDisabled();
        return;
      }
      if (disposed || currentRequest !== requestSeq) return;
      const settings = parseAwarenessSettings(raw);
      if (!settingsAllowAwareness(settings)) {
        resetDisabled();
        return;
      }
      connectSocket();
    };

    checkSettingsRef.current = () => {
      if (controlled && reloadSettingsRef.current) {
        void reloadSettingsRef.current().catch(() => undefined);
        return;
      }
      void checkSettings();
    };
    void checkSettings();

    let channel: BroadcastChannel | null = null;
    let onFocus: (() => void) | null = null;
    let onVisibility: (() => void) | null = null;
    if (!controlled) {
      const focusHandler = (): void => {
        void checkSettings();
      };
      const visibilityHandler = (): void => {
        if (!document.hidden) void checkSettings();
      };
      onFocus = focusHandler;
      onVisibility = visibilityHandler;
      window.addEventListener("focus", focusHandler);
      document.addEventListener("visibilitychange", visibilityHandler);
      if (typeof BroadcastChannel !== "undefined") {
        try {
          channel = new BroadcastChannel(AWARENESS_PREFERENCE_CHANNEL);
          channel.onmessage = (event: MessageEvent) => {
            if (disposed || !isPreferenceInvalidation(event.data)) return;
            // Preference-only invalidation: wipe now, then re-read authoritative settings.
            resetDisabled();
            void checkSettings();
          };
        } catch {
          channel = null;
        }
      }
    }

    return () => {
      requestSeq++;
      disposed = true;
      if (onFocus) window.removeEventListener("focus", onFocus);
      if (onVisibility) document.removeEventListener("visibilitychange", onVisibility);
      if (channel) {
        try {
          channel.close();
        } catch {
          // Closing an already-closed channel is harmless.
        }
      }
      if (checkSettingsRef.current) checkSettingsRef.current = null;
      stopSocket(controlled && !sharedAllowedRef.current ? "invalidate" : "leave");
      wipeState();
    };
  }, [
    api,
    authenticated,
    sessionIdentity,
    workspaceId,
    noteId,
    role,
    writable,
    eligible,
    allowInsecureLoopback,
    controlled,
    sharedAllowed,
    scopeKey,
  ]);

  useEffect(() => {
    if (refreshTick === 0) return;
    checkSettingsRef.current?.();
  }, [refreshTick]);

  useEffect(() => {
    if (refreshKey === 0) return;
    checkSettingsRef.current?.();
  }, [refreshKey]);

  useEffect(() => {
    const current = socketRef.current;
    if (!current) return;
    current.setDisplayName(chosenDisplayName);
    current.setSelection(chosenSelection);
  }, [chosenDisplayName, chosenSelection]);

  return {
    status: currentView.status,
    participants: currentView.participants,
    epoch: currentView.epoch,
    seq: currentView.seq,
    refresh,
  };
}

export interface AwarenessSettingsState {
  readonly settings: AwarenessSettings | null;
  readonly loaded: boolean;
  readonly failed: boolean;
}

export interface UseAwarenessSettingsOptions {
  readonly api: WikiClient;
  readonly authenticated: boolean;
  readonly sessionIdentity: string;
  readonly workspaceId: string | null;
}

export interface AwarenessSaveToken {
  readonly key: string;
  readonly generation: number;
}

export type AwarenessSaveResult =
  | { readonly outcome: "applied"; readonly settings: AwarenessSettings }
  | { readonly outcome: "superseded" }
  | { readonly outcome: "ignored" }
  | { readonly outcome: "invalid" };

export interface UseAwarenessSettingsResult extends AwarenessSettingsState {
  readonly refresh: () => Promise<AwarenessSettings | null>;
  readonly beginSave: () => AwarenessSaveToken;
  readonly applySaved: (next: AwarenessSettings, token: AwarenessSaveToken) => AwarenessSaveResult;
  readonly reconcile: (token: AwarenessSaveToken) => boolean;
}

/** Shared GET/PUT state for GET/PUT /api/settings/awareness. Refreshes on
 * session/workspace changes, tab focus and preference-only cross-tab invalidations;
 * malformed or failed reads fail closed with no settings. */
export function useAwarenessSettings({
  api,
  authenticated,
  sessionIdentity,
  workspaceId,
}: UseAwarenessSettingsOptions): UseAwarenessSettingsResult {
  const key =
    authenticated && sessionIdentity ? JSON.stringify([sessionIdentity, workspaceId]) : "";
  const [snapshot, setSnapshot] = useState<{
    key: string;
    settings: AwarenessSettings | null;
    loaded: boolean;
    failed: boolean;
  }>(() => ({ key, settings: null, loaded: false, failed: false }));
  const keyRef = useRef(key);
  keyRef.current = key;
  const seqRef = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const authoritativeRef = useRef<{
    key: string;
    resolved: boolean;
    settings: AwarenessSettings | null;
  }>({ key: "", resolved: false, settings: null });
  const latestRequestRef = useRef<{
    request: number;
    key: string;
    promise: Promise<AwarenessSettings | null>;
  } | null>(null);
  const current =
    snapshot.key === key
      ? snapshot
      : { key, settings: null as AwarenessSettings | null, loaded: false, failed: false };

  const latestAuthoritative = useCallback(
    async (activeKey: string, request: number): Promise<AwarenessSettings | null> => {
      const latest = latestRequestRef.current;
      if (latest && latest.key === activeKey && latest.request > request) {
        try {
          await latest.promise;
        } catch {
          // The latest read records its own fail-closed authoritative result.
        }
      }
      if (keyRef.current !== activeKey) return null;
      const authoritative = authoritativeRef.current;
      return authoritative.key === activeKey && authoritative.resolved
        ? authoritative.settings
        : null;
    },
    [],
  );

  const load = useCallback((): Promise<AwarenessSettings | null> => {
    const activeKey = keyRef.current;
    const request = ++seqRef.current;
    const promise = (async (): Promise<AwarenessSettings | null> => {
      if (!activeKey) {
        setSnapshot({ key: "", settings: null, loaded: false, failed: false });
        return null;
      }
      let raw: unknown;
      try {
        raw = await api("/settings/awareness");
      } catch {
        if (keyRef.current !== activeKey) return null;
        if (request !== seqRef.current) return latestAuthoritative(activeKey, request);
        authoritativeRef.current = { key: activeKey, resolved: true, settings: null };
        setSnapshot({ key: activeKey, settings: null, loaded: true, failed: true });
        return null;
      }
      if (keyRef.current !== activeKey) return null;
      if (request !== seqRef.current) return latestAuthoritative(activeKey, request);
      const parsed = parseAwarenessSettings(raw);
      if (!parsed) {
        authoritativeRef.current = { key: activeKey, resolved: true, settings: null };
        setSnapshot({ key: activeKey, settings: null, loaded: true, failed: true });
        return null;
      }
      authoritativeRef.current = { key: activeKey, resolved: true, settings: parsed };
      setSnapshot((previous) => {
        if (
          previous.key === activeKey &&
          previous.loaded &&
          !previous.failed &&
          previous.settings !== null &&
          previous.settings.deployment_enabled === parsed.deployment_enabled &&
          previous.settings.opt_out === parsed.opt_out
        ) {
          return previous;
        }
        return { key: activeKey, settings: parsed, loaded: true, failed: false };
      });
      return parsed;
    })();
    latestRequestRef.current = { request, key: activeKey, promise };
    return promise;
  }, [api, latestAuthoritative]);

  useEffect(() => {
    seqRef.current++;
    authoritativeRef.current = { key, resolved: false, settings: null };
    if (!key) {
      setSnapshot({ key: "", settings: null, loaded: false, failed: false });
      return () => {
        seqRef.current++;
      };
    }
    const revalidate = (): void => {
      if (document.hidden) return;
      authoritativeRef.current = { key: keyRef.current, resolved: false, settings: null };
      setSnapshot({ key: keyRef.current, settings: null, loaded: false, failed: false });
      void load();
    };
    void load();
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(AWARENESS_PREFERENCE_CHANNEL);
        channelRef.current = channel;
        channel.onmessage = (event: MessageEvent) => {
          if (!isPreferenceInvalidation(event.data)) return;
          // Preference-only invalidation: wipe shared state synchronously, then re-read.
          authoritativeRef.current = { key: keyRef.current, resolved: false, settings: null };
          setSnapshot({ key: keyRef.current, settings: null, loaded: false, failed: false });
          void load();
        };
      } catch {
        channel = null;
      }
    }
    return () => {
      seqRef.current++;
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
      if (channel) {
        if (channelRef.current === channel) channelRef.current = null;
        try {
          channel.close();
        } catch {
          // Closing an already-closed channel is harmless.
        }
      }
    };
  }, [key, load]);

  const beginSave = useCallback(
    (): AwarenessSaveToken => ({ key: keyRef.current, generation: seqRef.current }),
    [],
  );

  const applySaved = useCallback(
    (next: AwarenessSettings, token: AwarenessSaveToken): AwarenessSaveResult => {
      if (!token.key || token.key !== keyRef.current) return { outcome: "ignored" };
      const parsed = parseAwarenessSettings(next);
      if (!parsed) return { outcome: "invalid" };
      if (token.generation !== seqRef.current) {
        // Superseded by a newer read, broadcast or preference generation: never
        // stamp the stale response; keep presence suspended and reconcile freshly.
        // A confirmed opt-out still requires sibling tabs to revalidate.
        if (parsed.opt_out) postPreferenceInvalidation(channelRef.current);
        authoritativeRef.current = { key: keyRef.current, resolved: false, settings: null };
        setSnapshot({ key: keyRef.current, settings: null, loaded: false, failed: false });
        void load();
        return { outcome: "superseded" };
      }
      seqRef.current++;
      authoritativeRef.current = { key: keyRef.current, resolved: true, settings: parsed };
      setSnapshot({ key: keyRef.current, settings: parsed, loaded: true, failed: false });
      // Reuse the receiving channel as sender so this tab does not invalidate itself.
      postPreferenceInvalidation(channelRef.current);
      return { outcome: "applied", settings: parsed };
    },
    [load],
  );

  const reconcile = useCallback(
    (token: AwarenessSaveToken): boolean => {
      if (!token.key || token.key !== keyRef.current) return false;
      authoritativeRef.current = { key: keyRef.current, resolved: false, settings: null };
      setSnapshot({ key: keyRef.current, settings: null, loaded: false, failed: false });
      postPreferenceInvalidation(channelRef.current);
      void load();
      return true;
    },
    [load],
  );

  return { ...current, refresh: load, beginSave, applySaved, reconcile };
}
