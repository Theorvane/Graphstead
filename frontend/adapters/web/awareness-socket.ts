import {
  AWARENESS_HEARTBEAT_MS,
  AWARENESS_MAX_SENDS_PER_SECOND,
  AWARENESS_MAX_TTL_MS,
  AWARENESS_PROTOCOL,
  AWARENESS_RATE_WINDOW_MS,
  AWARENESS_SCHEMA_VERSION,
  type AwarenessActiveFrame,
  type AwarenessClearFrame,
  type AwarenessConnectionStatus,
  type AwarenessErrorCode,
  type AwarenessInboundFrame,
  type AwarenessParticipant,
  type AwarenessSelection,
  isCanonicalAwarenessUuid,
  validateAwarenessDisplayName,
  validateAwarenessInboundFrame,
  validateAwarenessSelection,
} from "../../contracts/awareness";

const SOCKET_OPEN = 1;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const MAX_RECONNECT_EXPONENT = 6;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface AwarenessWebSocketLike {
  readonly readyState: number;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type AwarenessWebSocketConstructor = new (
  url: string,
  protocols: string,
) => AwarenessWebSocketLike;

export type AwarenessSocketErrorCode = AwarenessErrorCode | "protocol_error" | "socket_error";

export interface AwarenessSocketOptions {
  readonly workspace: string;
  readonly note: string;
  /** Explicitly chosen, caller-provided display name; never derived from account data. */
  readonly displayName?: string | null;
  readonly selection?: AwarenessSelection | null;
  readonly onStatus: (status: AwarenessConnectionStatus) => void;
  readonly onParticipants: (participants: readonly AwarenessParticipant[]) => void;
  readonly onError?: (code: AwarenessSocketErrorCode) => void;
  /** Re-checks deployment/opt-out/session/editability before any reconnect. */
  readonly refreshSettings?: () => Promise<boolean>;
  readonly allowInsecureLoopback?: boolean;
  readonly webSocket?: AwarenessWebSocketConstructor;
  readonly now?: () => number;
  readonly setTimeout?: (handler: () => void, timeoutMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

export interface AwarenessSocketClient {
  readonly status: AwarenessConnectionStatus;
  readonly epoch: string | null;
  readonly seq: number;
  readonly participants: readonly AwarenessParticipant[];
  setSelection(selection: AwarenessSelection | null): void;
  setDisplayName(displayName: string | null): void;
  /** Sends an explicit clear frame without optional fields, then wipes and stops. */
  leave(): void;
  /** Immediate local wipe for opt-out, revocation, logout, epoch change or settings loss. */
  invalidate(): void;
  close(): void;
}

/** Exact current-host WSS route with one canonical workspace selector. */
export function buildAwarenessSocketUrl(options: {
  readonly origin: string;
  readonly workspace: string;
  readonly note: string;
  readonly allowInsecureLoopback?: boolean;
}): string {
  if (!isCanonicalAwarenessUuid(options.note)) throw new Error("Invalid awareness note id");
  if (!isCanonicalAwarenessUuid(options.workspace))
    throw new Error("Invalid awareness workspace id");
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(options.origin);
  } catch {
    throw new Error("Invalid awareness origin");
  }
  if (parsedOrigin.username || parsedOrigin.password) throw new Error("Invalid awareness origin");
  const secure = parsedOrigin.protocol === "https:";
  const loopbackTest =
    parsedOrigin.protocol === "http:" &&
    options.allowInsecureLoopback === true &&
    LOOPBACK_HOSTS.has(parsedOrigin.hostname);
  if (!secure && !loopbackTest) throw new Error("Awareness requires WSS");
  const url = new URL(
    `/api/notes/${options.note}/awareness/ws`,
    `${parsedOrigin.protocol}//${parsedOrigin.host}`,
  );
  url.protocol = secure ? "wss:" : "ws:";
  url.searchParams.set("workspace", options.workspace);
  return url.toString();
}

function defaultMonotonicNow(): number {
  const performanceNow = globalThis.performance?.now?.bind(globalThis.performance);
  return performanceNow ? performanceNow() : Date.now();
}

/** Ephemeral awareness socket. Zero persistence: every frame and participant is memory-only. */
export function connectAwareness(options: AwarenessSocketOptions): AwarenessSocketClient {
  const origin =
    typeof window !== "undefined" && window.location ? window.location.origin : undefined;
  if (!origin) throw new Error("Awareness requires a browser origin");
  const url = buildAwarenessSocketUrl({
    origin,
    workspace: options.workspace,
    note: options.note,
    allowInsecureLoopback: options.allowInsecureLoopback,
  });
  const SocketCtor =
    options.webSocket ??
    (globalThis.WebSocket as unknown as AwarenessWebSocketConstructor | undefined);
  if (typeof SocketCtor !== "function") throw new Error("Awareness WebSocket unavailable");

  const readNow = options.now ?? defaultMonotonicNow;
  const schedule =
    options.setTimeout ??
    ((handler: () => void, timeoutMs: number) => globalThis.setTimeout(handler, timeoutMs));
  const cancel =
    options.clearTimeout ??
    ((handle: unknown) =>
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>));

  const NO_TIMER = Symbol("no-timer");
  let status: AwarenessConnectionStatus = "disabled";
  let stopped = false;
  let generation = 0;
  let socket: AwarenessWebSocketLike | null = null;
  let epoch: string | null = null;
  let lastSeq = -1;
  let hasSnapshot = false;
  let attempt = 0;
  let lastMonotonic = Number.NEGATIVE_INFINITY;
  let currentDisplayName = validateAwarenessDisplayName(options.displayName);
  let currentSelection = validateAwarenessSelection(options.selection);
  let participants = new Map<string, { view: AwarenessParticipant; expiresAt: number }>();
  let sendTimes: number[] = [];
  let pendingActive = false;

  let heartbeatTimer: unknown = NO_TIMER;
  let expiryTimer: unknown = NO_TIMER;
  let rateTimer: unknown = NO_TIMER;
  let reconnectTimer: unknown = NO_TIMER;

  const monotonicNow = (): number => {
    const raw = readNow();
    if (Number.isFinite(raw) && raw > lastMonotonic) lastMonotonic = raw;
    return Number.isFinite(lastMonotonic) ? lastMonotonic : 0;
  };

  const setStatus = (next: AwarenessConnectionStatus): void => {
    if (status === next) return;
    status = next;
    options.onStatus(next);
  };

  const clearHeartbeatTimer = (): void => {
    if (heartbeatTimer !== NO_TIMER) {
      cancel(heartbeatTimer);
      heartbeatTimer = NO_TIMER;
    }
  };
  const clearExpiryTimer = (): void => {
    if (expiryTimer !== NO_TIMER) {
      cancel(expiryTimer);
      expiryTimer = NO_TIMER;
    }
  };
  const clearRateTimer = (): void => {
    if (rateTimer !== NO_TIMER) {
      cancel(rateTimer);
      rateTimer = NO_TIMER;
    }
  };
  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== NO_TIMER) {
      cancel(reconnectTimer);
      reconnectTimer = NO_TIMER;
    }
  };
  const clearRuntimeTimers = (): void => {
    clearHeartbeatTimer();
    clearExpiryTimer();
    clearRateTimer();
    clearReconnectTimer();
  };

  const detachSocket = (target: AwarenessWebSocketLike): void => {
    target.onmessage = null;
    target.onclose = null;
    target.onerror = null;
  };

  const closeActiveSocket = (): void => {
    const target = socket;
    socket = null;
    if (!target) return;
    detachSocket(target);
    try {
      target.close();
    } catch {
      // The socket is already unusable; local state is wiped regardless.
    }
  };

  const publishParticipants = (): void => {
    options.onParticipants(Array.from(participants.values(), (entry) => entry.view));
  };

  const clearParticipantState = (): void => {
    clearExpiryTimer();
    clearRateTimer();
    pendingActive = false;
    participants = new Map();
    publishParticipants();
  };

  const retireConnection = (): void => {
    generation++;
    clearRuntimeTimers();
    closeActiveSocket();
    hasSnapshot = false;
    pendingActive = false;
  };

  const disable = (): void => {
    if (stopped) return;
    stopped = true;
    generation++;
    clearRuntimeTimers();
    closeActiveSocket();
    hasSnapshot = false;
    lastMonotonic = Number.NEGATIVE_INFINITY;
    epoch = null;
    lastSeq = -1;
    attempt = 0;
    clearParticipantState();
    setStatus("disabled");
  };

  const pruneExpired = (nowMs: number): boolean => {
    let changed = false;
    for (const [handle, entry] of [...participants.entries()]) {
      if (nowMs >= entry.expiresAt) {
        participants.delete(handle);
        changed = true;
      }
    }
    return changed;
  };

  const scheduleExpiry = (): void => {
    clearExpiryTimer();
    if (participants.size === 0 || stopped) return;
    const nowMs = monotonicNow();
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of participants.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - nowMs);
    const token = generation;
    expiryTimer = schedule(() => {
      expiryTimer = NO_TIMER;
      if (stopped || token !== generation || !hasSnapshot) return;
      const expired = pruneExpired(monotonicNow());
      if (expired) publishParticipants();
      scheduleExpiry();
    }, delay);
  };

  const activeFrame = (): AwarenessActiveFrame | null => {
    if (!epoch) return null;
    const frame: {
      type: "awareness";
      version: 1;
      epoch: string;
      state: "active";
      display_name?: string;
      selection?: AwarenessSelection;
    } = {
      type: "awareness",
      version: AWARENESS_SCHEMA_VERSION,
      epoch,
      state: "active",
    };
    if (currentDisplayName !== null) frame.display_name = currentDisplayName;
    if (currentSelection !== null) frame.selection = currentSelection;
    return frame;
  };

  const flushActive = (): void => {
    if (
      stopped ||
      !hasSnapshot ||
      status !== "live" ||
      !pendingActive ||
      !socket ||
      socket.readyState !== SOCKET_OPEN ||
      !epoch
    )
      return;
    clearRateTimer();
    const nowMs = monotonicNow();
    sendTimes = sendTimes.filter((sentAt) => nowMs - sentAt < AWARENESS_RATE_WINDOW_MS);
    if (sendTimes.length >= AWARENESS_MAX_SENDS_PER_SECOND) {
      const wait = Math.max(1, Math.ceil(sendTimes[0] + AWARENESS_RATE_WINDOW_MS - nowMs));
      const token = generation;
      rateTimer = schedule(() => {
        rateTimer = NO_TIMER;
        if (stopped || token !== generation) return;
        flushActive();
      }, wait);
      return;
    }
    const frame = activeFrame();
    if (!frame) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      options.onError?.("socket_error");
      handleTransientDisconnect();
      return;
    }
    sendTimes.push(nowMs);
    pendingActive = false;
  };

  const scheduleHeartbeat = (): void => {
    clearHeartbeatTimer();
    if (stopped) return;
    const token = generation;
    heartbeatTimer = schedule(() => {
      heartbeatTimer = NO_TIMER;
      if (stopped || token !== generation || !hasSnapshot || status !== "live") return;
      pendingActive = true;
      flushActive();
      scheduleHeartbeat();
    }, AWARENESS_HEARTBEAT_MS);
  };

  const queueActive = (): void => {
    if (stopped) return;
    if (hasSnapshot && status === "live") {
      pendingActive = true;
      flushActive();
    }
  };

  const scheduleReconnect = (): void => {
    if (stopped) return;
    clearReconnectTimer();
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.min(attempt, MAX_RECONNECT_EXPONENT),
    );
    attempt++;
    const token = generation;
    reconnectTimer = schedule(() => {
      reconnectTimer = NO_TIMER;
      if (stopped || token !== generation) return;
      void refreshAndOpen(token);
    }, delay);
  };

  const refreshAndOpen = async (token: number): Promise<void> => {
    if (stopped || token !== generation) return;
    let allowed = false;
    try {
      allowed = options.refreshSettings ? (await options.refreshSettings()) === true : false;
    } catch {
      if (stopped || token !== generation) return;
      clearParticipantState();
      setStatus("disconnected");
      scheduleReconnect();
      return;
    }
    if (stopped || token !== generation) return;
    if (!allowed) {
      disable();
      return;
    }
    openSocket();
  };

  const handleTransientDisconnect = (): void => {
    if (stopped) return;
    retireConnection();
    clearParticipantState();
    setStatus("disconnected");
    scheduleReconnect();
  };

  const requestResnapshot = (): void => {
    if (stopped) return;
    retireConnection();
    clearParticipantState();
    hasSnapshot = false;
    setStatus("connecting");
    const token = generation;
    void refreshAndOpen(token);
  };

  const handleEpochChange = (): void => {
    options.onError?.("epoch_changed");
    disable();
  };

  const handleProtocolViolation = (): void => {
    options.onError?.("protocol_error");
    disable();
  };

  const handleFrame = (frame: AwarenessInboundFrame): void => {
    if (frame.type === "error") {
      options.onError?.(frame.code);
      disable();
      return;
    }
    if (frame.type === "awareness_snapshot") {
      if (epoch !== null && frame.epoch !== epoch) {
        handleEpochChange();
        return;
      }
      epoch = frame.epoch;
      const nowMs = monotonicNow();
      const next = new Map<string, { view: AwarenessParticipant; expiresAt: number }>();
      for (const participant of frame.participants) {
        const capped = Math.min(participant.ttl_remaining_ms, AWARENESS_MAX_TTL_MS);
        if (capped <= 0) continue;
        next.set(participant.handle, { view: participant, expiresAt: nowMs + capped });
      }
      participants = next;
      lastSeq = frame.seq;
      hasSnapshot = true;
      attempt = 0;
      setStatus("live");
      publishParticipants();
      scheduleExpiry();
      scheduleHeartbeat();
      pendingActive = true;
      flushActive();
      return;
    }
    if (!hasSnapshot) {
      handleProtocolViolation();
      return;
    }
    if (epoch === null || frame.epoch !== epoch) {
      handleEpochChange();
      return;
    }
    if (frame.seq > lastSeq + 1) {
      requestResnapshot();
      return;
    }
    if (frame.seq <= lastSeq) return;
    lastSeq = frame.seq;
    const nowMs = monotonicNow();
    const expired = pruneExpired(nowMs);
    if (frame.action === "upsert") {
      const capped = Math.min(frame.participant.ttl_remaining_ms, AWARENESS_MAX_TTL_MS);
      if (capped <= 0) participants.delete(frame.participant.handle);
      else
        participants.set(frame.participant.handle, {
          view: frame.participant,
          expiresAt: nowMs + capped,
        });
      publishParticipants();
      scheduleExpiry();
      return;
    }
    const removed = participants.delete(frame.handle);
    if (expired || removed) {
      publishParticipants();
      scheduleExpiry();
    }
  };

  const handleSocketClosed = (code: number): void => {
    if (code === 1008 || (code >= 4400 && code < 4500)) {
      options.onError?.(code === 4403 ? "awareness_disabled" : "unauthorized");
      disable();
      return;
    }
    handleTransientDisconnect();
  };

  const openSocket = (): void => {
    if (stopped) return;
    closeActiveSocket();
    clearRuntimeTimers();
    generation++;
    hasSnapshot = false;
    pendingActive = false;
    setStatus("connecting");
    const token = generation;
    let target: AwarenessWebSocketLike;
    try {
      target = new SocketCtor(url, AWARENESS_PROTOCOL);
    } catch {
      options.onError?.("socket_error");
      handleTransientDisconnect();
      return;
    }
    socket = target;
    target.onmessage = (event) => {
      if (stopped || token !== generation || socket !== target) return;
      if (typeof event.data !== "string") {
        handleProtocolViolation();
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        handleProtocolViolation();
        return;
      }
      const frame = validateAwarenessInboundFrame(parsed);
      if (!frame) {
        handleProtocolViolation();
        return;
      }
      handleFrame(frame);
    };
    target.onclose = (event) => {
      if (stopped || token !== generation || socket !== target) return;
      handleSocketClosed(typeof event?.code === "number" ? event.code : 1006);
    };
    target.onerror = () => {
      if (stopped || token !== generation || socket !== target) return;
      options.onError?.("socket_error");
      handleTransientDisconnect();
    };
  };

  const setSelection = (selection: AwarenessSelection | null): void => {
    currentSelection = validateAwarenessSelection(selection);
    queueActive();
  };

  const setDisplayName = (displayName: string | null): void => {
    currentDisplayName = validateAwarenessDisplayName(displayName);
    queueActive();
  };

  const leave = (): void => {
    if (stopped) return;
    const target = socket;
    const clearEpoch = epoch;
    // Clear requires THIS socket's snapshot (never a prior epoch) and shares
    // the rolling send budget; teardown stays immediate either way.
    if (target && target.readyState === SOCKET_OPEN && hasSnapshot && clearEpoch) {
      const nowMs = monotonicNow();
      sendTimes = sendTimes.filter((sentAt) => nowMs - sentAt < AWARENESS_RATE_WINDOW_MS);
      if (sendTimes.length < AWARENESS_MAX_SENDS_PER_SECOND) {
        const clear: AwarenessClearFrame = {
          type: "awareness",
          version: AWARENESS_SCHEMA_VERSION,
          epoch: clearEpoch,
          state: "clear",
        };
        try {
          target.send(JSON.stringify(clear));
          sendTimes.push(nowMs);
        } catch {
          // Clear delivery is best effort; local wipe still happens immediately.
        }
      }
    }
    disable();
  };

  const api: AwarenessSocketClient = {
    get status() {
      return status;
    },
    get epoch() {
      return epoch;
    },
    get seq() {
      return lastSeq;
    },
    get participants() {
      return Array.from(participants.values(), (entry) => entry.view);
    },
    setSelection,
    setDisplayName,
    leave,
    invalidate: disable,
    close: disable,
  };

  openSocket();
  return api;
}
