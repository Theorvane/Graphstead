import type {
  CollaborationFeatureGuard,
  CollaborationRole,
  MultiTabCoordinationPort,
  OutboxAckReceipt,
  OutboxEntry,
  OutboxOperation,
  OutboxRecord,
  OutboxScope,
  OutboxStoragePort,
  OutboxTransportOutcome,
  OutboxTransportPort,
  RejectedOperationRecord,
  SyncStateEvent,
  SyncStateSnapshot,
  TabInvalidationEvent,
} from "../contracts/collaboration-outbox";
import { createCollaborationFeatureGuard } from "./collaboration-feature-guard";
import { createInitialSyncState, reduceSyncState } from "./collaboration-sync-state";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const MAX_OUTBOX_ENTRIES = 128;
export const MAX_OUTBOX_OPERATION_BYTES = 384 * 1024;
export const MAX_OUTBOX_PAYLOAD_TOTAL_BYTES = 1024 * 1024;
export const MAX_OUTBOX_RECEIPTS = 128;
export const DEFAULT_FLUSH_LEASE_TTL_MS = 5000;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function base64ByteLength(value: string, maxBytes: number): number {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(maxBytes / 3) * 4 ||
    !BASE64_PATTERN.test(value)
  ) {
    throw new Error("Invalid lossless base64 payload");
  }
  if (value.length === 0) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const bytes = (value.length / 4) * 3 - padding;
  if (bytes > maxBytes) throw new Error("Outbox payload capacity exceeded");
  return bytes;
}

function sameScope(left: OutboxScope, right: OutboxScope): boolean {
  return (
    left.account === right.account &&
    left.workspace === right.workspace &&
    left.note === right.note &&
    left.epoch === right.epoch
  );
}

export interface OfflineOutboxCoordinatorOptions {
  readonly scope: OutboxScope;
  readonly replicaId: string;
  readonly role: CollaborationRole;
  readonly writable: boolean;
  readonly consented: () => boolean;
  readonly storage: OutboxStoragePort;
  readonly transport: OutboxTransportPort;
  readonly tabs?: MultiTabCoordinationPort;
  readonly guard?: CollaborationFeatureGuard;
  readonly now?: () => number;
  readonly online?: boolean;
  readonly flushLeaseTtlMs?: number;
  readonly onStateChange?: (state: SyncStateSnapshot) => void;
}

export interface EnqueueOperationInput {
  readonly operationId: string;
  readonly payload: string;
  readonly baseRevision?: number;
  readonly noteId?: string;
  readonly epoch?: string;
  readonly clientSeq?: number;
}

export interface EnqueueOperationResult {
  readonly status: "enqueued" | "duplicate_ignored";
  readonly operation: OutboxOperation;
  readonly state: SyncStateSnapshot;
}

export interface FlushOutboxResult {
  readonly flushedCount: number;
  readonly skippedReason?:
    | "feature_disabled"
    | "halted"
    | "offline"
    | "not_writable"
    | "rejected_pending"
    | "lease_held_by_peer"
    | "lease_closed"
    | "lease_expired"
    | "empty";
  readonly leaseFencingToken?: number;
  readonly state: SyncStateSnapshot;
}

interface ParsedStoredRecord {
  readonly nextClientSeq: number;
  readonly committedServerSeq: number;
  readonly committedRevision: number;
  readonly canonicalSnapshot: string;
  readonly entries: OutboxEntry[];
  readonly receipts: Map<string, OutboxAckReceipt>;
  readonly hadInFlight: boolean;
  readonly haltedReason?: "permission_lost" | "epoch_changed" | "storage_error";
}

/** Persistent offline outbox coordinator with honest sync-state tracking,
 * strict per-note FIFO ordering, idempotency checks, crash/reload recovery,
 * bounded multi-tab flush leases, and explicit default-OFF / awareness guards.
 */
export class OfflineOutboxCoordinator {
  private readonly scope: Readonly<OutboxScope>;
  private readonly replicaId: string;
  private readonly role: CollaborationRole;
  private readonly storage: OutboxStoragePort;
  private readonly transport: OutboxTransportPort;
  private readonly tabs: MultiTabCoordinationPort | null;
  private readonly guard: CollaborationFeatureGuard;
  private readonly now: () => number;
  private readonly consented: () => boolean;
  private readonly flushLeaseTtlMs: number;
  private readonly onStateChange?: (state: SyncStateSnapshot) => void;

  private unsubscribeTabs: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();
  private storageChain: Promise<void> = Promise.resolve();
  private stateSnapshot: SyncStateSnapshot;
  private nextClientSeq = 1;
  private committedServerSeq = 0;
  private committedRevision = 0;
  private canonicalSnapshot = "";
  private entries: OutboxEntry[] = [];
  private receipts = new Map<string, OutboxAckReceipt>();
  private hydrated = false;
  private epochInvalidated = false;
  private epochInvalidationMeta: { reason: string; canonicalRevision?: number } | null = null;
  private haltedReason?: "permission_lost" | "epoch_changed" | "storage_error";

  constructor(options: OfflineOutboxCoordinatorOptions) {
    if (
      !isUuid(options.scope.account) ||
      !isUuid(options.scope.workspace) ||
      !isUuid(options.scope.note) ||
      !isUuid(options.scope.epoch) ||
      !isUuid(options.replicaId)
    ) {
      throw new Error("Invalid outbox scope or replica identifier");
    }
    this.scope = Object.freeze({ ...options.scope });
    this.replicaId = options.replicaId;
    this.role = options.role;
    this.storage = options.storage;
    this.transport = options.transport;
    this.tabs = options.tabs ?? null;
    this.guard = options.guard ?? createCollaborationFeatureGuard();
    this.now = options.now ?? (() => Date.now());
    this.consented = options.consented;
    this.flushLeaseTtlMs = options.flushLeaseTtlMs ?? DEFAULT_FLUSH_LEASE_TTL_MS;
    this.onStateChange = options.onStateChange;

    const effectiveWritable = options.role === "viewer" ? false : options.writable;
    this.stateSnapshot = createInitialSyncState({
      epoch: this.scope.epoch,
      noteId: this.scope.note,
      writable: effectiveWritable,
      online: options.online ?? true,
    });

    if (this.tabs) {
      this.unsubscribeTabs = this.tabs.onInvalidation((event) => {
        this.handleTabInvalidation(event);
      });
    }
  }

  get state(): SyncStateSnapshot {
    return this.stateSnapshot;
  }

  get snapshot(): string {
    return this.canonicalSnapshot;
  }

  get pendingOperations(): readonly OutboxOperation[] {
    return this.entries
      .filter((entry) => entry.status === "pending" || entry.status === "in_flight")
      .map((entry) => ({ ...entry.operation }));
  }

  private isPermissionLost(): boolean {
    return this.stateSnapshot.state === "permission_lost";
  }

  private isEpochHalted(): boolean {
    return this.epochInvalidated || this.haltedReason === "epoch_changed";
  }

  private isTerminallyHalted(): boolean {
    return this.isPermissionLost() || this.isEpochHalted();
  }

  private get leaseResourceKey(): string {
    return `graphstead:outbox:${this.scope.workspace}:${this.scope.note}:${this.scope.epoch}`;
  }

  private dispatch(event: SyncStateEvent): SyncStateSnapshot {
    this.stateSnapshot = reduceSyncState(this.stateSnapshot, event);
    this.onStateChange?.(this.stateSnapshot);
    return this.stateSnapshot;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private runOnStorageChain<T>(work: () => Promise<T>): Promise<T> {
    const run = this.storageChain.then(work, work);
    this.storageChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private pendingCount(): number {
    return this.entries.filter(
      (entry) => entry.status === "pending" || entry.status === "in_flight",
    ).length;
  }

  private rejectedRecords(): RejectedOperationRecord[] {
    return this.entries
      .filter((entry) => entry.status === "rejected")
      .map((entry) => ({
        operation: { ...entry.operation },
        code: entry.rejectionCode ?? "unknown_rejection",
        reason: entry.rejectionReason ?? "Operation rejected",
        rejectedAtMs: entry.rejectedAtMs ?? this.now(),
        ...(entry.canonicalRevision !== undefined
          ? { canonicalRevision: entry.canonicalRevision }
          : {}),
      }));
  }

  private buildRecord(
    overrides: {
      nextClientSeq?: number;
      committedServerSeq?: number;
      committedRevision?: number;
      canonicalSnapshot?: string;
      entries?: readonly OutboxEntry[];
      receipts?: readonly OutboxAckReceipt[];
      haltedReason?: "permission_lost" | "epoch_changed" | "storage_error";
    } = {},
  ): OutboxRecord {
    const entries = overrides.entries ?? this.entries;
    const receipts = overrides.receipts ?? [...this.receipts.values()];
    const haltedReason = overrides.haltedReason ?? this.haltedReason;
    // Enforce monotonic cursors against both in-memory fields and reducer state.
    const committedServerSeq = Math.max(
      overrides.committedServerSeq ?? this.committedServerSeq,
      this.committedServerSeq,
      this.stateSnapshot.durableHeadSeq,
    );
    const committedRevision = Math.max(
      overrides.committedRevision ?? this.committedRevision,
      this.committedRevision,
      this.stateSnapshot.canonicalRevision,
    );
    return {
      version: 1,
      scope: { ...this.scope },
      replicaId: this.replicaId,
      nextClientSeq: overrides.nextClientSeq ?? this.nextClientSeq,
      committedServerSeq,
      committedRevision,
      canonicalSnapshot: overrides.canonicalSnapshot ?? this.canonicalSnapshot,
      entries: entries.map((entry) => ({
        ...entry,
        operation: { ...entry.operation },
      })),
      receipts: receipts.map((receipt) => ({ ...receipt })),
      ...(haltedReason ? { haltedReason } : {}),
    };
  }

  private validateAndMergeReceipt(receipt: OutboxAckReceipt): Map<string, OutboxAckReceipt> {
    const existing = this.receipts.get(receipt.operationId);
    if (existing) {
      if (
        existing.serverSeq !== receipt.serverSeq ||
        existing.canonicalRevision !== receipt.canonicalRevision
      ) {
        throw new Error("Conflicting acknowledgement receipt for operation");
      }
      return new Map(this.receipts);
    }
    const next = new Map(this.receipts);
    next.set(receipt.operationId, { ...receipt });
    while (next.size > MAX_OUTBOX_RECEIPTS) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    return next;
  }

  private parseStoredRecord(record: OutboxRecord): ParsedStoredRecord {
    if (
      record.version !== 1 ||
      !sameScope(record.scope, this.scope) ||
      record.replicaId !== this.replicaId
    ) {
      this.markEpochChangedSynchronously(
        "Persisted outbox scope or epoch mismatch",
        undefined,
        false,
      );
      throw new Error("Persisted outbox scope or epoch mismatch");
    }

    let previousSeq = 0;
    const seenIds = new Set<string>();
    const recoveredEntries: OutboxEntry[] = [];
    let hadInFlight = false;

    for (const entry of record.entries) {
      const op = entry.operation;
      if (
        !isUuid(op.operationId) ||
        seenIds.has(op.operationId) ||
        op.noteId !== this.scope.note ||
        op.epoch !== this.scope.epoch ||
        !Number.isSafeInteger(op.clientSeq) ||
        op.clientSeq <= previousSeq ||
        !Number.isSafeInteger(op.baseRevision) ||
        op.baseRevision < 0
      ) {
        this.haltedReason = "storage_error";
        this.dispatch({
          type: "storage_failed",
          reason: "Persisted outbox ordering or identity corruption",
        });
        throw new Error("Persisted outbox ordering or identity corruption");
      }
      const exactBytes = base64ByteLength(op.payload, MAX_OUTBOX_OPERATION_BYTES);
      if (exactBytes !== op.payloadBytes) {
        this.haltedReason = "storage_error";
        this.dispatch({ type: "storage_failed", reason: "Persisted payload byte mismatch" });
        throw new Error("Persisted payload byte mismatch");
      }
      seenIds.add(op.operationId);
      previousSeq = op.clientSeq;

      if (entry.status === "in_flight") {
        hadInFlight = true;
        recoveredEntries.push({
          ...entry,
          operation: { ...op },
          status: "pending",
        });
      } else {
        recoveredEntries.push({
          ...entry,
          operation: { ...op },
        });
      }
    }

    if (!Number.isSafeInteger(record.nextClientSeq) || record.nextClientSeq <= previousSeq) {
      this.haltedReason = "storage_error";
      this.dispatch({ type: "storage_failed", reason: "Invalid persisted sequence cursor" });
      throw new Error("Invalid persisted sequence cursor");
    }

    if (record.canonicalSnapshot) {
      base64ByteLength(record.canonicalSnapshot, 1024 * 1024);
    }

    const nextReceipts = new Map<string, OutboxAckReceipt>();
    for (const receipt of record.receipts) {
      const existing = nextReceipts.get(receipt.operationId);
      if (
        existing &&
        (existing.serverSeq !== receipt.serverSeq ||
          existing.canonicalRevision !== receipt.canonicalRevision)
      ) {
        throw new Error("Conflicting acknowledgement receipt for operation");
      }
      nextReceipts.set(receipt.operationId, { ...receipt });
    }

    return {
      nextClientSeq: record.nextClientSeq,
      committedServerSeq: record.committedServerSeq,
      committedRevision: record.committedRevision,
      canonicalSnapshot: record.canonicalSnapshot,
      entries: recoveredEntries,
      receipts: nextReceipts,
      hadInFlight,
      haltedReason: record.haltedReason,
    };
  }

  private applyParsedRecordToMemory(parsed: ParsedStoredRecord): boolean {
    const epochActive = this.isEpochHalted() || parsed.haltedReason === "epoch_changed";
    const reason = this.epochInvalidationMeta?.reason ?? "Epoch changed";
    const metaRevision = this.epochInvalidationMeta?.canonicalRevision;
    const rejectedAtMs = this.now();

    const mergedEntries = epochActive
      ? parsed.entries.map((entry) => {
          if (entry.status === "rejected") return entry;
          return {
            ...entry,
            status: "rejected" as const,
            rejectionCode: "epoch_changed" as const,
            rejectionReason: reason,
            rejectedAtMs,
            ...(metaRevision !== undefined ? { canonicalRevision: metaRevision } : {}),
          };
        })
      : parsed.entries;

    const priorRevision = Math.max(this.committedRevision, this.stateSnapshot.canonicalRevision);
    const priorServerSeq = Math.max(this.committedServerSeq, this.stateSnapshot.durableHeadSeq);
    this.nextClientSeq = Math.max(this.nextClientSeq, parsed.nextClientSeq);
    this.committedServerSeq = Math.max(priorServerSeq, parsed.committedServerSeq);
    this.committedRevision = Math.max(priorRevision, parsed.committedRevision, metaRevision ?? 0);
    if (
      parsed.canonicalSnapshot &&
      (!this.canonicalSnapshot || parsed.committedRevision >= priorRevision)
    ) {
      this.canonicalSnapshot = parsed.canonicalSnapshot;
    }
    this.entries = mergedEntries;
    this.receipts = parsed.receipts;
    if (epochActive) {
      this.epochInvalidated = true;
      this.haltedReason = "epoch_changed";
    } else {
      this.haltedReason = parsed.haltedReason;
    }
    this.hydrated = true;
    return epochActive;
  }

  private handleTabInvalidation(event: TabInvalidationEvent): void {
    if (
      event.reason === "permission_lost" ||
      event.reason === "logout" ||
      event.reason === "purge"
    ) {
      void this.handlePermissionLost(`Cross-tab invalidation (${event.reason})`, false);
    } else if (event.reason === "epoch_changed") {
      void this.handleEpochChanged("Cross-tab epoch invalidation", undefined, false);
    }
  }

  /** Awareness (#46) is strictly excluded; viewers and editors alike are blocked. */
  publishAwareness(): never {
    return this.guard.assertAwarenessBlocked({ role: this.role });
  }

  /** Restore persisted state after reload/reconnect/crash.
   * Any crashed `in_flight` entries are deterministically returned to `pending`
   * in exact ascending `clientSeq` order with original idempotency keys preserved.
   * Coordinates atomically on `storageChain` so concurrent epoch invalidation
   * preserves loaded durable operations as recoverable rejected entries.
   */
  async restore(): Promise<SyncStateSnapshot> {
    return this.serialize(async () => {
      if (this.isPermissionLost()) return this.stateSnapshot;
      if (!this.guard.flags.offlineOutboxEnabled) {
        throw new Error("Offline outbox is disabled by default");
      }
      if (!this.consented()) {
        await this.handlePermissionLost("Offline persistence consent unavailable", true);
        throw new Error("Offline persistence consent required");
      }
      if (this.hydrated && this.isEpochHalted()) {
        return this.stateSnapshot;
      }

      return this.runOnStorageChain(async () => {
        if (this.isPermissionLost()) return this.stateSnapshot;
        if (this.hydrated && this.isEpochHalted()) return this.stateSnapshot;

        let record: OutboxRecord | null;
        try {
          record = await this.storage.load();
        } catch {
          if (this.isTerminallyHalted()) return this.stateSnapshot;
          this.haltedReason = "storage_error";
          this.dispatch({ type: "storage_failed", reason: "Failed to load persisted outbox" });
          throw new Error("Failed to load persisted outbox");
        }

        if (this.isPermissionLost()) return this.stateSnapshot;

        if (!record) {
          this.hydrated = true;
          if (this.isEpochHalted() && this.consented()) {
            await this.storage.save(this.buildRecord()).catch(() => undefined);
          }
          return this.stateSnapshot;
        }

        const parsed = this.parseStoredRecord(record);
        const epochActive = this.applyParsedRecordToMemory(parsed);

        if ((parsed.hadInFlight || epochActive) && this.haltedReason !== "permission_lost") {
          await this.storage.save(this.buildRecord());
        }
        if (this.isPermissionLost()) return this.stateSnapshot;

        return this.dispatch({
          type: "restored",
          durableHeadSeq: this.committedServerSeq,
          canonicalRevision: this.committedRevision,
          pendingCount: this.pendingCount(),
          rejectedOperations: this.rejectedRecords(),
          online: this.stateSnapshot.online,
          writable: this.role === "viewer" ? false : this.stateSnapshot.writable,
          haltedReason: this.haltedReason,
        });
      });
    });
  }

  /** Enqueue a lossless local operation with idempotency and strict per-note sequence checks. */
  async enqueue(input: EnqueueOperationInput): Promise<EnqueueOperationResult> {
    return this.serialize(async () => {
      this.guard.assertWriteAllowed({
        role: this.role,
        writable: this.stateSnapshot.writable,
        consented: this.consented(),
      });

      if (this.isPermissionLost()) {
        throw new Error("Outbox halted after permission loss");
      }
      if (this.isEpochHalted() || this.stateSnapshot.halted) {
        throw new Error("Outbox is halted and requires recovery");
      }
      if (!isUuid(input.operationId)) {
        throw new Error("Invalid operation idempotency key");
      }
      if (input.noteId !== undefined && input.noteId !== this.scope.note) {
        throw new Error("Cross-note operation rejected");
      }
      if (input.epoch !== undefined && input.epoch !== this.scope.epoch) {
        throw new Error("Stale-epoch operation rejected");
      }

      const payloadBytes = base64ByteLength(input.payload, MAX_OUTBOX_OPERATION_BYTES);

      // Idempotency check against already-acked receipts and queued entries.
      const priorReceipt = this.receipts.get(input.operationId);
      if (priorReceipt) {
        const syntheticOp: OutboxOperation = {
          operationId: input.operationId,
          noteId: this.scope.note,
          epoch: this.scope.epoch,
          clientSeq: this.nextClientSeq - 1,
          baseRevision: input.baseRevision ?? this.committedRevision,
          payload: input.payload,
          payloadBytes,
          createdAtMs: this.now(),
        };
        return {
          status: "duplicate_ignored",
          operation: syntheticOp,
          state: this.stateSnapshot,
        };
      }

      const existing = this.entries.find(
        (entry) => entry.operation.operationId === input.operationId,
      );
      if (existing) {
        if (
          existing.operation.payload !== input.payload ||
          existing.operation.payloadBytes !== payloadBytes
        ) {
          throw new Error("Conflicting payload for existing idempotency key");
        }
        return {
          status: "duplicate_ignored",
          operation: { ...existing.operation },
          state: this.stateSnapshot,
        };
      }

      if (this.entries.length >= MAX_OUTBOX_ENTRIES) {
        throw new Error("Outbox operation count capacity exceeded");
      }

      const totalPayloadBytes = this.entries.reduce(
        (sum, entry) => sum + entry.operation.payloadBytes,
        payloadBytes,
      );
      if (totalPayloadBytes > MAX_OUTBOX_PAYLOAD_TOTAL_BYTES) {
        throw new Error("Outbox total payload byte capacity exceeded");
      }

      const clientSeq = input.clientSeq ?? this.nextClientSeq;
      if (!Number.isSafeInteger(clientSeq) || clientSeq < this.nextClientSeq) {
        throw new Error("Out-of-order or regressed per-note client sequence");
      }

      const baseRevision = input.baseRevision ?? this.committedRevision;
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        throw new Error("Invalid base revision");
      }

      const operation: OutboxOperation = {
        operationId: input.operationId,
        noteId: this.scope.note,
        epoch: this.scope.epoch,
        clientSeq,
        baseRevision,
        payload: input.payload,
        payloadBytes,
        createdAtMs: this.now(),
      };

      const nextEntries: OutboxEntry[] = [
        ...this.entries,
        {
          operation,
          status: "pending",
          attempts: 0,
        },
      ];
      const nextSeq = clientSeq + 1;

      try {
        await this.runOnStorageChain(async () => {
          if (this.isPermissionLost()) {
            throw new Error("Outbox halted after permission loss");
          }
          if (this.isEpochHalted()) {
            throw new Error("Outbox halted after epoch change");
          }
          await this.storage.save(
            this.buildRecord({ entries: nextEntries, nextClientSeq: nextSeq }),
          );
        });
      } catch {
        if (this.isPermissionLost()) {
          throw new Error("Outbox halted after permission loss");
        }
        if (this.isEpochHalted()) {
          throw new Error("Outbox halted after epoch change");
        }
        this.haltedReason = "storage_error";
        this.dispatch({ type: "storage_failed", reason: "Outbox persistence write failed" });
        throw new Error("Outbox persistence write failed");
      }

      if (this.isPermissionLost()) {
        throw new Error("Outbox halted after permission loss");
      }
      if (this.isEpochHalted()) {
        throw new Error("Outbox halted after epoch change");
      }

      this.entries = nextEntries;
      this.nextClientSeq = nextSeq;
      this.hydrated = true;
      const state = this.dispatch({
        type: "operation_enqueued",
        pendingCount: this.pendingCount(),
      });
      this.tabs?.broadcastInvalidation("outbox_updated");
      return { status: "enqueued", operation, state };
    });
  }

  /** Flush pending operations in strict ascending `clientSeq` order with
   * single-leader multi-tab lease fencing and atomic `in_flight` -> `acked`/`rejected` persistence.
   */
  async flush(): Promise<FlushOutboxResult> {
    return this.serialize(async () => {
      if (!this.guard.flags.offlineOutboxEnabled) {
        return { flushedCount: 0, skippedReason: "feature_disabled", state: this.stateSnapshot };
      }
      if (this.stateSnapshot.halted || this.isTerminallyHalted()) {
        return { flushedCount: 0, skippedReason: "halted", state: this.stateSnapshot };
      }
      if (!this.stateSnapshot.online) {
        return { flushedCount: 0, skippedReason: "offline", state: this.stateSnapshot };
      }
      if (this.role === "viewer" || !this.stateSnapshot.writable || !this.consented()) {
        return { flushedCount: 0, skippedReason: "not_writable", state: this.stateSnapshot };
      }
      if (this.rejectedRecords().length > 0) {
        return { flushedCount: 0, skippedReason: "rejected_pending", state: this.stateSnapshot };
      }
      if (this.pendingCount() === 0) {
        return { flushedCount: 0, skippedReason: "empty", state: this.stateSnapshot };
      }

      let leaseToken: string | null = null;
      let leaseFencingToken: number | undefined;
      let releaseLease: (() => Promise<void>) | null = null;
      let leaseStillActive = () => true;

      if (this.tabs && this.guard.canUseMultiTabLease().allowed) {
        const acquisition = await this.tabs.tryAcquireFlushLease(
          this.leaseResourceKey,
          this.flushLeaseTtlMs,
        );
        if (!acquisition.acquired) {
          return {
            flushedCount: 0,
            skippedReason:
              acquisition.reason === "held_by_peer" ? "lease_held_by_peer" : "lease_closed",
            state: this.stateSnapshot,
          };
        }
        const lease = acquisition.lease;
        leaseToken = `${lease.leaseId}:${lease.fencingToken}`;
        leaseFencingToken = lease.fencingToken;
        leaseStillActive = () => lease.isActive(this.now());
        releaseLease = () => lease.release();
      }

      let flushedCount = 0;
      try {
        while (true) {
          if (this.stateSnapshot.halted || this.isTerminallyHalted()) {
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (!leaseStillActive()) {
            return {
              flushedCount,
              skippedReason: "lease_expired",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (this.rejectedRecords().length > 0) {
            return {
              flushedCount,
              skippedReason: "rejected_pending",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          // Strict per-note FIFO: always inspect index 0, never bypass an unresolved head.
          if (this.entries.length === 0) break;
          const head = this.entries[0];
          if (head.status === "rejected") {
            return {
              flushedCount,
              skippedReason: "rejected_pending",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (head.status !== "pending") {
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          const inFlightEntry: OutboxEntry = {
            ...head,
            status: "in_flight",
            attempts: head.attempts + 1,
          };
          const inFlightEntries = [inFlightEntry, ...this.entries.slice(1)];

          // Persist `in_flight` BEFORE sending so crash mid-flight recovers with exact operationId.
          try {
            const saved = await this.runOnStorageChain(async () => {
              if (this.stateSnapshot.halted || this.isTerminallyHalted()) return "halted" as const;
              if (!leaseStillActive()) return "lease_expired" as const;
              await this.storage.save(this.buildRecord({ entries: inFlightEntries }));
              return "saved" as const;
            });
            if (saved !== "saved") {
              return {
                flushedCount,
                skippedReason: saved,
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
          } catch {
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            this.haltedReason = "storage_error";
            this.dispatch({
              type: "storage_failed",
              reason: "Failed to persist in-flight transition",
            });
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          // Recheck epoch/permission fence AND lease ownership immediately after the in-flight save
          // and before invoking transport so an expired lease or retired epoch can never transmit.
          if (this.stateSnapshot.halted || this.isTerminallyHalted()) {
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (!leaseStillActive()) {
            return {
              flushedCount,
              skippedReason: "lease_expired",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          this.entries = inFlightEntries;
          this.dispatch({
            type: "flush_started",
            operationId: inFlightEntry.operation.operationId,
          });

          let outcome: OutboxTransportOutcome;
          try {
            outcome = await this.transport.sendOperation(inFlightEntry.operation, leaseToken);
          } catch (error) {
            const reason =
              error instanceof Error && error.message ? error.message : "Transport send rejected";
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            const idx = this.entries.findIndex(
              (entry) => entry.operation.operationId === inFlightEntry.operation.operationId,
            );
            const recoveredEntries =
              idx !== -1 && this.entries[idx].status === "in_flight"
                ? [
                    ...this.entries.slice(0, idx),
                    { ...this.entries[idx], status: "pending" as const },
                    ...this.entries.slice(idx + 1),
                  ]
                : this.entries;
            if (!leaseStillActive()) {
              this.entries = recoveredEntries;
              return {
                flushedCount,
                skippedReason: "lease_expired",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            try {
              const saved = await this.runOnStorageChain(async () => {
                if (this.isTerminallyHalted()) return "halted" as const;
                await this.storage.save(this.buildRecord({ entries: recoveredEntries }));
                return "saved" as const;
              });
              if (saved !== "saved") {
                return {
                  flushedCount,
                  skippedReason: saved,
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
            } catch {
              if (this.isTerminallyHalted()) {
                return {
                  flushedCount,
                  skippedReason: "halted",
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
              this.entries = recoveredEntries;
              this.haltedReason = "storage_error";
              this.dispatch({
                type: "storage_failed",
                reason: "Failed to persist transport error recovery",
              });
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            this.entries = recoveredEntries;
            this.dispatch({
              type: "operation_retryable_failure",
              offline: false,
              reason,
            });
            return {
              flushedCount,
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          // Recheck terminal revocation/epoch fence or expired lease after transport boundary.
          if (this.isTerminallyHalted()) {
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (!leaseStillActive()) {
            // Lease expired while transport was in flight: revert local view back to pending
            // without overwriting storage owned by a newer lease holder.
            const idx = this.entries.findIndex(
              (entry) => entry.operation.operationId === inFlightEntry.operation.operationId,
            );
            if (idx !== -1 && this.entries[idx].status === "in_flight") {
              this.entries = [
                ...this.entries.slice(0, idx),
                { ...this.entries[idx], status: "pending" },
                ...this.entries.slice(idx + 1),
              ];
            }
            return {
              flushedCount,
              skippedReason: "lease_expired",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          const currentIndex = this.entries.findIndex(
            (entry) => entry.operation.operationId === inFlightEntry.operation.operationId,
          );
          if (currentIndex === -1) break;

          if (outcome.kind === "acked") {
            const receipt = outcome.receipt;
            if (
              receipt.operationId !== inFlightEntry.operation.operationId ||
              !Number.isSafeInteger(receipt.serverSeq) ||
              receipt.serverSeq < 1 ||
              !Number.isSafeInteger(receipt.canonicalRevision) ||
              receipt.canonicalRevision < 0
            ) {
              this.haltedReason = "storage_error";
              this.dispatch({
                type: "storage_failed",
                reason: "Invalid acknowledgement receipt from transport",
              });
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            let nextReceipts: Map<string, OutboxAckReceipt>;
            try {
              nextReceipts = this.validateAndMergeReceipt(receipt);
            } catch {
              this.haltedReason = "storage_error";
              this.dispatch({
                type: "storage_failed",
                reason: "Conflicting acknowledgement receipt from transport",
              });
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            const nextSeq = Math.max(this.committedServerSeq, receipt.serverSeq);
            const nextRev = Math.max(this.committedRevision, receipt.canonicalRevision);
            const nextEntries = [
              ...this.entries.slice(0, currentIndex),
              ...this.entries.slice(currentIndex + 1),
            ];
            try {
              const saved = await this.runOnStorageChain(async () => {
                if (this.isTerminallyHalted()) return "halted" as const;
                await this.storage.save(
                  this.buildRecord({
                    committedServerSeq: nextSeq,
                    committedRevision: nextRev,
                    entries: nextEntries,
                    receipts: [...nextReceipts.values()],
                  }),
                );
                return "saved" as const;
              });
              if (saved !== "saved") {
                return {
                  flushedCount,
                  skippedReason: saved,
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
            } catch {
              if (this.isTerminallyHalted()) {
                return {
                  flushedCount,
                  skippedReason: "halted",
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
              this.haltedReason = "storage_error";
              this.dispatch({
                type: "storage_failed",
                reason: "Failed to persist durable acknowledgement",
              });
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            this.receipts = nextReceipts;
            this.committedServerSeq = Math.max(this.committedServerSeq, nextSeq);
            this.committedRevision = Math.max(
              this.committedRevision,
              nextRev,
              this.stateSnapshot.canonicalRevision,
            );
            this.entries = nextEntries;
            flushedCount++;
            this.dispatch({
              type: "operation_acked",
              receipt,
              remainingPending: this.pendingCount(),
            });
            continue;
          }

          if (outcome.kind === "retryable_error") {
            const retryEntries = [
              ...this.entries.slice(0, currentIndex),
              { ...this.entries[currentIndex], status: "pending" as const },
              ...this.entries.slice(currentIndex + 1),
            ];
            try {
              const saved = await this.runOnStorageChain(async () => {
                if (this.isTerminallyHalted()) return "halted" as const;
                await this.storage.save(this.buildRecord({ entries: retryEntries }));
                return "saved" as const;
              });
              if (saved !== "saved") {
                return {
                  flushedCount,
                  skippedReason: saved,
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
            } catch {
              if (this.isTerminallyHalted()) {
                return {
                  flushedCount,
                  skippedReason: "halted",
                  leaseFencingToken,
                  state: this.stateSnapshot,
                };
              }
              this.entries = retryEntries;
              this.haltedReason = "storage_error";
              this.dispatch({ type: "storage_failed", reason: "Failed to persist retry state" });
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            this.entries = retryEntries;
            this.dispatch({
              type: "operation_retryable_failure",
              offline: outcome.offline,
              reason: outcome.reason,
            });
            return {
              flushedCount,
              skippedReason: outcome.offline ? "offline" : undefined,
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          if (
            outcome.kind === "permission_lost" ||
            (outcome.kind === "rejected" && outcome.code === "permission_lost")
          ) {
            await this.handlePermissionLost(outcome.reason, true);
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          if (
            outcome.kind === "epoch_changed" ||
            (outcome.kind === "rejected" && outcome.code === "epoch_changed")
          ) {
            await this.handleEpochChanged(outcome.reason, outcome.canonicalRevision, true);
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }

          // Rejected operation: keep explicitly recoverable, never silently drop or skip ahead.
          const rejectedAtMs = this.now();
          const nextRevision =
            outcome.canonicalRevision !== undefined
              ? Math.max(this.committedRevision, outcome.canonicalRevision)
              : this.committedRevision;
          const rejectedEntry: OutboxEntry = {
            ...this.entries[currentIndex],
            status: "rejected",
            rejectionCode: outcome.code,
            rejectionReason: outcome.reason,
            rejectedAtMs,
            ...(outcome.canonicalRevision !== undefined
              ? { canonicalRevision: outcome.canonicalRevision }
              : {}),
          };
          const rejectedEntries = [
            ...this.entries.slice(0, currentIndex),
            rejectedEntry,
            ...this.entries.slice(currentIndex + 1),
          ];
          try {
            const saved = await this.runOnStorageChain(async () => {
              if (this.isTerminallyHalted()) return "halted" as const;
              await this.storage.save(
                this.buildRecord({ committedRevision: nextRevision, entries: rejectedEntries }),
              );
              return "saved" as const;
            });
            if (saved !== "saved") {
              return {
                flushedCount,
                skippedReason: saved,
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
          } catch {
            if (this.isTerminallyHalted()) {
              return {
                flushedCount,
                skippedReason: "halted",
                leaseFencingToken,
                state: this.stateSnapshot,
              };
            }
            this.committedRevision = Math.max(
              this.committedRevision,
              nextRevision,
              this.stateSnapshot.canonicalRevision,
            );
            this.entries = rejectedEntries;
            this.haltedReason = "storage_error";
            this.dispatch({ type: "storage_failed", reason: "Failed to persist rejected state" });
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          if (this.isTerminallyHalted()) {
            return {
              flushedCount,
              skippedReason: "halted",
              leaseFencingToken,
              state: this.stateSnapshot,
            };
          }
          this.committedRevision = Math.max(
            this.committedRevision,
            nextRevision,
            this.stateSnapshot.canonicalRevision,
          );
          this.entries = rejectedEntries;
          this.dispatch({
            type: "operation_rejected",
            rejected: {
              operation: { ...rejectedEntry.operation },
              code: outcome.code,
              reason: outcome.reason,
              rejectedAtMs,
              ...(outcome.canonicalRevision !== undefined
                ? { canonicalRevision: outcome.canonicalRevision }
                : {}),
            },
            remainingPending: this.pendingCount(),
            halt: false,
          });
          return {
            flushedCount,
            skippedReason: "rejected_pending",
            leaseFencingToken,
            state: this.stateSnapshot,
          };
        }

        return { flushedCount, leaseFencingToken, state: this.stateSnapshot };
      } finally {
        if (releaseLease) {
          await releaseLease().catch(() => undefined);
        }
      }
    });
  }

  /** Advance canonical snapshot/revision monotonically; rejects stale regression and
   * never overwrites newer canonical source or silently drops rejected ops.
   */
  async applyCanonicalSnapshot(
    canonicalSnapshot: string,
    serverSeq: number,
    canonicalRevision: number,
  ): Promise<boolean> {
    return this.serialize(async () => {
      if (this.isTerminallyHalted()) return false;
      if (
        !Number.isSafeInteger(serverSeq) ||
        serverSeq < 0 ||
        !Number.isSafeInteger(canonicalRevision) ||
        canonicalRevision < 0
      ) {
        throw new Error("Invalid canonical snapshot cursor");
      }
      if (canonicalSnapshot) {
        base64ByteLength(canonicalSnapshot, 1024 * 1024);
      }
      if (
        canonicalRevision < this.committedRevision ||
        canonicalRevision < this.stateSnapshot.canonicalRevision ||
        serverSeq < this.committedServerSeq ||
        serverSeq < this.stateSnapshot.durableHeadSeq
      ) {
        return false;
      }

      return this.runOnStorageChain(async () => {
        if (
          this.isTerminallyHalted() ||
          canonicalRevision < this.committedRevision ||
          canonicalRevision < this.stateSnapshot.canonicalRevision ||
          serverSeq < this.committedServerSeq ||
          serverSeq < this.stateSnapshot.durableHeadSeq
        ) {
          return false;
        }
        if (this.guard.flags.offlineOutboxEnabled && this.consented()) {
          await this.storage.save(
            this.buildRecord({
              canonicalSnapshot,
              committedServerSeq: serverSeq,
              committedRevision: canonicalRevision,
            }),
          );
        }
        // Recheck terminal epoch/permission fences and monotonic cursors after async save
        // so an epoch change arriving mid-save cannot be regressed by this stale candidate.
        if (
          this.isTerminallyHalted() ||
          canonicalRevision < this.committedRevision ||
          canonicalRevision < this.stateSnapshot.canonicalRevision ||
          serverSeq < this.committedServerSeq ||
          serverSeq < this.stateSnapshot.durableHeadSeq
        ) {
          return false;
        }
        this.canonicalSnapshot = canonicalSnapshot;
        this.committedServerSeq = Math.max(
          this.committedServerSeq,
          serverSeq,
          this.stateSnapshot.durableHeadSeq,
        );
        this.committedRevision = Math.max(
          this.committedRevision,
          canonicalRevision,
          this.stateSnapshot.canonicalRevision,
        );
        this.hydrated = true;
        this.dispatch({
          type: "canonical_advanced",
          serverSeq: this.committedServerSeq,
          canonicalRevision: this.committedRevision,
        });
        return true;
      });
    });
  }

  markOffline(): SyncStateSnapshot {
    return this.dispatch({ type: "network_offline" });
  }

  markReconnecting(): SyncStateSnapshot {
    return this.dispatch({ type: "reconnect_started" });
  }

  markReconnected(writable?: boolean): SyncStateSnapshot {
    const effectiveWritable =
      this.role === "viewer"
        ? false
        : writable !== undefined
          ? writable
          : this.stateSnapshot.writable;
    return this.dispatch({ type: "reconnected", writable: effectiveWritable });
  }

  reportIndexingStarted(revision: number): SyncStateSnapshot {
    return this.dispatch({ type: "indexing_started", revision });
  }

  reportIndexingCompleted(revision: number): SyncStateSnapshot {
    return this.dispatch({ type: "indexing_completed", revision });
  }

  /** Export explicitly retained rejected operations only after live authorization check. */
  async exportRejectedOperations(
    authorize: () => Promise<boolean>,
  ): Promise<readonly RejectedOperationRecord[]> {
    if (this.isPermissionLost()) {
      throw new Error("Recovery export denied after permission loss");
    }
    const allowed = await authorize();
    if (!allowed || this.isPermissionLost()) {
      throw new Error("Recovery authorization required");
    }
    return this.rejectedRecords();
  }

  /** Explicitly dismiss one rejected operation only after live authorization and durable
   * persistence succeed. Never drops retained bytes in memory when persistence fails.
   */
  async acknowledgeRejectedOperation(
    operationId: string,
    authorize: () => Promise<boolean>,
  ): Promise<SyncStateSnapshot> {
    return this.serialize(async () => {
      if (this.isPermissionLost()) {
        throw new Error("Outbox halted after permission loss");
      }
      const allowed = await authorize();
      if (!allowed || this.isPermissionLost()) {
        throw new Error("Recovery authorization required");
      }
      return this.runOnStorageChain(async () => {
        if (this.isPermissionLost()) {
          throw new Error("Outbox halted after permission loss");
        }
        const exists = this.entries.some(
          (entry) => entry.status === "rejected" && entry.operation.operationId === operationId,
        );
        if (!exists) return this.stateSnapshot;

        const wasEpochHalted = this.isEpochHalted();
        const nextEntries = this.entries.filter(
          (entry) => !(entry.status === "rejected" && entry.operation.operationId === operationId),
        );
        if (this.guard.flags.offlineOutboxEnabled && this.consented()) {
          await this.storage.save(this.buildRecord({ entries: nextEntries }));
        }
        if (this.isPermissionLost()) {
          throw new Error("Outbox halted after permission loss");
        }
        if (!wasEpochHalted && this.isEpochHalted()) {
          return this.stateSnapshot;
        }
        this.entries = nextEntries;
        return this.dispatch({ type: "rejected_acknowledged", operationId });
      });
    });
  }

  private markEpochChangedSynchronously(
    reason: string,
    canonicalRevision: number | undefined,
    broadcast: boolean,
  ): void {
    if (this.isPermissionLost()) return;
    const alreadyInvalidated = this.epochInvalidated;
    this.epochInvalidated = true;
    this.haltedReason = "epoch_changed";
    const mergedMetaRevision =
      canonicalRevision !== undefined
        ? Math.max(this.epochInvalidationMeta?.canonicalRevision ?? 0, canonicalRevision)
        : this.epochInvalidationMeta?.canonicalRevision;
    this.epochInvalidationMeta = {
      reason,
      ...(mergedMetaRevision !== undefined ? { canonicalRevision: mergedMetaRevision } : {}),
    };
    const rejectedAtMs = this.now();
    if (canonicalRevision !== undefined) {
      this.committedRevision = Math.max(
        this.committedRevision,
        canonicalRevision,
        this.stateSnapshot.canonicalRevision,
      );
    }
    const newlyRejected: RejectedOperationRecord[] = [];
    this.entries = this.entries.map((entry) => {
      if (entry.status === "rejected") return entry;
      const updated: OutboxEntry = {
        ...entry,
        status: "rejected",
        rejectionCode: "epoch_changed",
        rejectionReason: reason,
        rejectedAtMs,
        ...(canonicalRevision !== undefined ? { canonicalRevision } : {}),
      };
      newlyRejected.push({
        operation: { ...entry.operation },
        code: "epoch_changed",
        reason,
        rejectedAtMs,
        ...(canonicalRevision !== undefined ? { canonicalRevision } : {}),
      });
      return updated;
    });
    this.dispatch({
      type: "epoch_changed",
      reason,
      canonicalRevision: mergedMetaRevision,
      rejectedOperations: newlyRejected,
    });
    if (broadcast && !alreadyInvalidated) {
      this.tabs?.broadcastInvalidation("epoch_changed");
    }
  }

  /** Synchronously fences the retired epoch outside the flush serialization chain
   * so active/stalled flushes cannot transmit later old-epoch operations, then
   * atomically merges any unloaded durable record and persists the halted state
   * on the storage chain without ever overwriting durable recovery bytes with empty state.
   */
  async handleEpochChanged(
    reason: string,
    canonicalRevision?: number,
    broadcast = true,
  ): Promise<SyncStateSnapshot> {
    this.markEpochChangedSynchronously(reason, canonicalRevision, broadcast);
    if (!this.isPermissionLost() && this.guard.flags.offlineOutboxEnabled && this.consented()) {
      await this.runOnStorageChain(async () => {
        if (this.isPermissionLost()) return;
        if (!this.hydrated) {
          let existing: OutboxRecord | null;
          try {
            existing = await this.storage.load();
          } catch {
            // Never overwrite durable storage with an unloaded empty queue on load error.
            return;
          }
          if (this.isPermissionLost()) return;
          if (existing) {
            try {
              const parsed = this.parseStoredRecord(existing);
              this.applyParsedRecordToMemory(parsed);
              this.dispatch({
                type: "epoch_changed",
                reason: this.epochInvalidationMeta?.reason ?? reason,
                canonicalRevision: this.committedRevision,
                rejectedOperations: this.rejectedRecords(),
              });
            } catch {
              return;
            }
          } else {
            this.hydrated = true;
          }
        }
        if (this.isPermissionLost()) return;
        await this.storage.save(this.buildRecord());
      }).catch(() => undefined);
    }
    return this.stateSnapshot;
  }

  /** Terminal revocation/logout handler: redacts memory synchronously, broadcasts
   * opaque cross-tab invalidation, and purges account storage immediately without
   * deadlocking on a stalled transport call.
   */
  async handlePermissionLost(reason: string, broadcast = true): Promise<SyncStateSnapshot> {
    // Synchronous redaction before yielding so concurrent callers observe permission_lost immediately.
    this.haltedReason = "permission_lost";
    this.canonicalSnapshot = "";
    this.entries = [];
    this.receipts.clear();
    this.hydrated = true;
    this.dispatch({ type: "permission_lost", reason });
    if (broadcast) {
      this.tabs?.broadcastInvalidation("permission_lost");
    }
    await this.storage.purgeAccount();
    return this.stateSnapshot;
  }

  close(): void {
    this.unsubscribeTabs?.();
    this.unsubscribeTabs = null;
  }
}
