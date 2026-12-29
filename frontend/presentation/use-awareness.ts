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

/** Preference-only cross-tab invalidation: never includes names or settings. */
export function broadcastAwarenessPreferenceChanged(): void {
  try {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(AWARENESS_PREFERENCE_CHANNEL);
    channel.postMessage(PREFERENCE_MESSAGE);
    channel.close();
  } catch {
    // Best effort; the receiving tab always re-reads settings authoritatively.
  }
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

    const checkSettings = async (): Promise<void> => {
      const currentRequest = ++requestSeq;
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

    checkSettingsRef.current = () => {
      void checkSettings();
    };
    void checkSettings();

    const onFocus = (): void => {
      void checkSettings();
    };
    const onVisibility = (): void => {
      if (!document.hidden) void checkSettings();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);

    let channel: BroadcastChannel | null = null;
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

    return () => {
      requestSeq++;
      disposed = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      if (channel) {
        try {
          channel.close();
        } catch {
          // Closing an already-closed channel is harmless.
        }
      }
      if (checkSettingsRef.current) checkSettingsRef.current = null;
      stopSocket("leave");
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
