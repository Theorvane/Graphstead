import type {
  MultiTabCoordinationMode,
  MultiTabCoordinationPort,
  MultiTabLeaseHandle,
  MultiTabLeaseResult,
  TabInvalidationEvent,
  TabInvalidationReason,
} from "../../contracts/collaboration-outbox";

/** Cross-tab safety only: never relay source, scopes, identities or credentials.
 * Every tab owns its own socket/replica; correctness has no elected leader.
 */
export function watchCollaborationInvalidation(invalidate: () => void): {
  revoke: () => void;
  close: () => void;
} {
  if (typeof BroadcastChannel === "undefined")
    throw new Error("Cross-tab invalidation unavailable");
  const channel = new BroadcastChannel("graphstead-source-invalidation-v1");
  channel.onmessage = () => invalidate();
  return {
    revoke() {
      invalidate();
      channel.postMessage("invalidate");
    },
    close() {
      channel.close();
    },
  };
}

export interface WebLockLike {
  readonly name: string;
}

export interface WebLocksLike {
  request<T>(
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: WebLockLike | null) => Promise<T> | T,
  ): Promise<T>;
}

export interface BroadcastChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike;

export interface MultiTabCoordinatorOptions {
  readonly tabId?: string;
  readonly channelName?: string;
  readonly locks?: WebLocksLike | null;
  readonly channelFactory?: BroadcastChannelFactory | null;
  readonly now?: () => number;
  readonly nextFencingToken?: () => number;
  readonly maxLeaseTtlMs?: number;
  readonly defaultLeaseTtlMs?: number;
  readonly scheduleTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearScheduledTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

const VALID_INVALIDATION_REASONS = new Set<TabInvalidationReason>([
  "permission_lost",
  "logout",
  "epoch_changed",
  "outbox_updated",
  "purge",
]);
const INVALIDATION_MESSAGE_TYPE = "collaboration-invalidation-v1";
const MIN_LEASE_TTL_MS = 50;
const DEFAULT_MAX_LEASE_TTL_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 5000;

interface WireInvalidationMessage {
  type: typeof INVALIDATION_MESSAGE_TYPE;
  reason: TabInvalidationReason;
  senderId: string;
  seq: number;
}

function parseWireInvalidation(raw: unknown): WireInvalidationMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== "reason,senderId,seq,type") return null;
  if (record.type !== INVALIDATION_MESSAGE_TYPE) return null;
  if (
    typeof record.reason !== "string" ||
    !VALID_INVALIDATION_REASONS.has(record.reason as TabInvalidationReason)
  ) {
    return null;
  }
  if (typeof record.senderId !== "string" || record.senderId.length === 0) return null;
  if (typeof record.seq !== "number" || !Number.isSafeInteger(record.seq) || record.seq < 1) {
    return null;
  }
  return {
    type: INVALIDATION_MESSAGE_TYPE,
    reason: record.reason as TabInvalidationReason,
    senderId: record.senderId,
    seq: record.seq,
  };
}

function detectWebLocks(): WebLocksLike | null {
  const nav = (globalThis as { navigator?: { locks?: WebLocksLike } }).navigator;
  if (nav?.locks && typeof nav.locks.request === "function") return nav.locks;
  return null;
}

function detectBroadcastChannelFactory(): BroadcastChannelFactory | null {
  const ctor = (globalThis as { BroadcastChannel?: new (name: string) => BroadcastChannelLike })
    .BroadcastChannel;
  if (typeof ctor === "function") return (name) => new ctor(name);
  return null;
}

function randomTabId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoObj?.randomUUID === "function") return cryptoObj.randomUUID();
  return `tab-${Math.random().toString(36).slice(2)}`;
}

/** Bounded multi-tab coordination adapter:
 * - Single-leader flush lease via Web Locks (`ifAvailable: true`) with bounded TTL
 *   and monotonic fencing tokens, degrading safely to a local single-flight mutex
 *   when Web Locks is absent.
 * - Opaque cross-tab invalidation via BroadcastChannel (never relays source,
 *   scopes, identities or credentials), degrading safely to a no-op when absent.
 */
export class BrowserMultiTabCoordinator implements MultiTabCoordinationPort {
  readonly mode: MultiTabCoordinationMode;
  private readonly tabId: string;
  private readonly locks: WebLocksLike | null;
  private readonly channel: BroadcastChannelLike | null;
  private readonly now: () => number;
  private readonly nextFencingToken: () => number;
  private readonly maxLeaseTtlMs: number;
  private readonly defaultLeaseTtlMs: number;
  private readonly scheduleTimeout: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearScheduledTimeout: (handle: ReturnType<typeof setTimeout>) => void;

  private closed = false;
  private localFencingCounter = 0;
  private broadcastSeq = 0;
  private readonly listeners = new Set<(event: TabInvalidationEvent) => void>();
  private readonly localLocks = new Set<string>();
  private readonly activeReleasers = new Set<() => Promise<void>>();

  constructor(options: MultiTabCoordinatorOptions = {}) {
    this.tabId = options.tabId ?? randomTabId();
    this.locks = options.locks === undefined ? detectWebLocks() : options.locks;
    const channelFactory =
      options.channelFactory === undefined
        ? detectBroadcastChannelFactory()
        : options.channelFactory;
    let channel: BroadcastChannelLike | null = null;
    if (channelFactory) {
      try {
        channel = channelFactory(options.channelName ?? "graphstead-outbox-invalidation-v1");
      } catch {
        channel = null;
      }
    }
    this.channel = channel;
    this.now = options.now ?? (() => Date.now());
    this.nextFencingToken = options.nextFencingToken ?? (() => ++this.localFencingCounter);
    this.maxLeaseTtlMs = Math.max(
      MIN_LEASE_TTL_MS,
      options.maxLeaseTtlMs ?? DEFAULT_MAX_LEASE_TTL_MS,
    );
    this.defaultLeaseTtlMs = Math.min(
      this.maxLeaseTtlMs,
      Math.max(MIN_LEASE_TTL_MS, options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS),
    );
    this.scheduleTimeout = options.scheduleTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearScheduledTimeout =
      options.clearScheduledTimeout ?? ((handle) => clearTimeout(handle));

    if (this.locks && this.channel) this.mode = "web-locks-and-broadcast";
    else if (this.locks) this.mode = "web-locks-only";
    else if (this.channel) this.mode = "broadcast-only";
    else this.mode = "noop-fallback";

    if (this.channel) {
      this.channel.onmessage = (event) => {
        if (this.closed) return;
        const parsed = parseWireInvalidation(event.data);
        if (!parsed || parsed.senderId === this.tabId) return;
        const delivered: TabInvalidationEvent = {
          reason: parsed.reason,
          senderId: parsed.senderId,
          seq: parsed.seq,
        };
        for (const listener of [...this.listeners]) {
          try {
            listener(delivered);
          } catch {
            // Isolate listener errors so other subscribers still observe invalidation.
          }
        }
      };
    }
  }

  private clampTtl(ttlMs?: number): number {
    if (ttlMs === undefined || !Number.isFinite(ttlMs)) return this.defaultLeaseTtlMs;
    return Math.min(this.maxLeaseTtlMs, Math.max(MIN_LEASE_TTL_MS, Math.floor(ttlMs)));
  }

  private createLeaseHandle(
    resourceKey: string,
    ttlMs: number,
    onRelease: () => void,
    waitReleased?: () => Promise<void>,
  ): MultiTabLeaseHandle {
    const acquiredAtMs = this.now();
    const expiresAtMs = acquiredAtMs + ttlMs;
    const fencingToken = this.nextFencingToken();
    const leaseId = `${this.tabId}:${fencingToken}:${resourceKey}`;
    let active = true;

    const finish = () => {
      if (!active) return;
      active = false;
      this.clearScheduledTimeout(timer);
      this.activeReleasers.delete(release);
      onRelease();
    };

    const release = async (): Promise<void> => {
      finish();
      if (waitReleased) {
        await waitReleased().catch(() => undefined);
      }
    };

    const timer = this.scheduleTimeout(finish, ttlMs);
    this.activeReleasers.add(release);

    return {
      leaseId,
      fencingToken,
      acquiredAtMs,
      expiresAtMs,
      isActive: (nowMs?: number) => {
        if (!active || this.closed) return false;
        const current = nowMs ?? this.now();
        if (current >= expiresAtMs) {
          finish();
          return false;
        }
        return true;
      },
      release,
    };
  }

  async tryAcquireFlushLease(resourceKey: string, ttlMs?: number): Promise<MultiTabLeaseResult> {
    if (this.closed) return { acquired: false, reason: "closed" };
    if (!resourceKey || typeof resourceKey !== "string") {
      return { acquired: false, reason: "aborted" };
    }
    const clampedTtl = this.clampTtl(ttlMs);

    if (!this.locks) {
      if (this.localLocks.has(resourceKey)) {
        return { acquired: false, reason: "held_by_peer" };
      }
      this.localLocks.add(resourceKey);
      const lease = this.createLeaseHandle(resourceKey, clampedTtl, () => {
        this.localLocks.delete(resourceKey);
      });
      return { acquired: true, lease };
    }

    return new Promise<MultiTabLeaseResult>((resolveAcquisition) => {
      let settled = false;
      const settle = (result: MultiTabLeaseResult) => {
        if (settled) return;
        settled = true;
        resolveAcquisition(result);
      };

      try {
        let requestDone: Promise<void> = Promise.resolve();
        requestDone = this.locks!.request(
          resourceKey,
          { mode: "exclusive", ifAvailable: true },
          (lock) => {
            if (!lock) {
              settle({ acquired: false, reason: "held_by_peer" });
              return;
            }
            if (this.closed) {
              settle({ acquired: false, reason: "closed" });
              return;
            }
            let releaseLock!: () => void;
            const held = new Promise<void>((done) => {
              releaseLock = done;
            });
            const lease = this.createLeaseHandle(
              resourceKey,
              clampedTtl,
              releaseLock,
              () => requestDone,
            );
            settle({ acquired: true, lease });
            return held;
          },
        ).catch(() => {
          settle({ acquired: false, reason: "aborted" });
        });
      } catch {
        settle({ acquired: false, reason: "aborted" });
      }
    });
  }

  onInvalidation(listener: (event: TabInvalidationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  broadcastInvalidation(reason: TabInvalidationReason): void {
    if (this.closed || !VALID_INVALIDATION_REASONS.has(reason)) return;
    const message: WireInvalidationMessage = {
      type: INVALIDATION_MESSAGE_TYPE,
      reason,
      senderId: this.tabId,
      seq: ++this.broadcastSeq,
    };
    if (!this.channel) return;
    try {
      this.channel.postMessage(message);
    } catch {
      // Broadcast errors must not break local revocation or sync teardown.
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const release of [...this.activeReleasers]) {
      void release();
    }
    this.activeReleasers.clear();
    this.localLocks.clear();
    this.listeners.clear();
    try {
      this.channel?.close();
    } catch {
      // Ignore already-closed channel errors during teardown.
    }
  }
}

/** Deterministic multi-tab test hub simulating exclusive Web Locks,
 * BroadcastChannel delivery across peer tabs, and monotonic fencing tokens.
 */
export function createInMemoryTabHub(): {
  readonly locks: WebLocksLike;
  readonly channelFactory: BroadcastChannelFactory;
  readonly sentFrames: unknown[];
  nextFencingToken(): number;
  createCoordinator(
    options?: Omit<MultiTabCoordinatorOptions, "locks" | "channelFactory" | "nextFencingToken">,
  ): BrowserMultiTabCoordinator;
} {
  const heldLocks = new Set<string>();
  const channels = new Map<string, Set<BroadcastChannelLike>>();
  const sentFrames: unknown[] = [];
  let fencingCounter = 0;

  const locks: WebLocksLike = {
    async request<T>(
      name: string,
      _options: { mode: "exclusive"; ifAvailable: true },
      callback: (lock: WebLockLike | null) => Promise<T> | T,
    ): Promise<T> {
      if (heldLocks.has(name)) {
        return await callback(null);
      }
      heldLocks.add(name);
      try {
        return await callback({ name });
      } finally {
        heldLocks.delete(name);
      }
    },
  };

  const channelFactory: BroadcastChannelFactory = (name: string) => {
    let open = true;
    let group = channels.get(name);
    if (!group) {
      group = new Set();
      channels.set(name, group);
    }
    const channel: BroadcastChannelLike = {
      onmessage: null,
      postMessage(message: unknown) {
        if (!open) throw new Error("BroadcastChannel closed");
        const cloned = structuredClone(message);
        sentFrames.push(cloned);
        for (const peer of [...(channels.get(name) ?? [])]) {
          if (peer === channel) continue;
          peer.onmessage?.({ data: structuredClone(cloned) });
        }
      },
      close() {
        open = false;
        channels.get(name)?.delete(channel);
      },
    };
    group.add(channel);
    return channel;
  };

  const nextFencingToken = () => ++fencingCounter;

  return {
    locks,
    channelFactory,
    sentFrames,
    nextFencingToken,
    createCoordinator(options = {}) {
      return new BrowserMultiTabCoordinator({
        ...options,
        locks,
        channelFactory,
        nextFencingToken,
      });
    },
  };
}
