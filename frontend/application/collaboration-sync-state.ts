import type { AwarenessConnectionStatus } from "../contracts/awareness";
import type {
  RejectedOperationRecord,
  SyncLifecycleState,
  SyncStateEvent,
  SyncStateSnapshot,
} from "../contracts/collaboration-outbox";

export interface InitialSyncStateOptions {
  readonly epoch: string;
  readonly noteId: string;
  readonly writable?: boolean;
  readonly online?: boolean;
  readonly durableHeadSeq?: number;
  readonly canonicalRevision?: number;
  readonly awareness?: AwarenessConnectionStatus;
}

const safeNonNegative = (value: number | undefined): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const awarenessStatuses: readonly AwarenessConnectionStatus[] = [
  "disabled",
  "connecting",
  "live",
  "disconnected",
];

const safeAwarenessStatus = (value: unknown): AwarenessConnectionStatus =>
  typeof value === "string" && (awarenessStatuses as readonly string[]).includes(value)
    ? (value as AwarenessConnectionStatus)
    : "disabled";

function mergeRejected(
  existing: readonly RejectedOperationRecord[],
  incoming: readonly RejectedOperationRecord[],
): readonly RejectedOperationRecord[] {
  if (!incoming.length) return existing;
  const byId = new Map<string, RejectedOperationRecord>();
  for (const item of existing) byId.set(item.operation.operationId, item);
  for (const item of incoming) byId.set(item.operation.operationId, item);
  return [...byId.values()].sort((a, b) => a.operation.clientSeq - b.operation.clientSeq);
}

function resolveHealthyState(snapshot: {
  online: boolean;
  pendingCount: number;
  rejectedCount: number;
  halted: boolean;
  canonicalRevision: number;
  indexingRevision: number | null;
  indexedRevision: number | null;
  reconnecting?: boolean;
}): SyncLifecycleState {
  if (snapshot.rejectedCount > 0 || snapshot.halted) return "failed";
  if (snapshot.reconnecting) return "reconnecting";
  if (!snapshot.online) return "offline";
  if (snapshot.pendingCount > 0) return "local_pending";
  if (
    snapshot.indexingRevision !== null &&
    snapshot.indexingRevision >= snapshot.canonicalRevision &&
    (snapshot.indexedRevision === null || snapshot.indexedRevision < snapshot.indexingRevision)
  ) {
    return "indexing";
  }
  return "durable_committed";
}

export function createInitialSyncState(options: InitialSyncStateOptions): SyncStateSnapshot {
  const online = options.online ?? true;
  const durableHeadSeq = safeNonNegative(options.durableHeadSeq);
  const canonicalRevision = safeNonNegative(options.canonicalRevision);
  return {
    state: online ? "durable_committed" : "offline",
    epoch: options.epoch,
    noteId: options.noteId,
    writable: options.writable ?? false,
    online,
    durableHeadSeq,
    canonicalRevision,
    indexingRevision: null,
    indexedRevision: null,
    pendingCount: 0,
    inFlightOperationId: null,
    rejectedOperations: [],
    lastFailureCode: null,
    lastFailureReason: null,
    awareness: safeAwarenessStatus(options.awareness),
    halted: false,
  };
}

/** Pure honest sync-state reducer.
 * - `permission_lost` is strictly terminal and clears readable pending/rejected payloads.
 * - `durable_committed` never implies `indexing` completion.
 * - Rejected operations are retained explicitly until authorized recovery acknowledgement.
 * - `canonicalRevision` and `durableHeadSeq` are strictly monotonic (never regressed).
 */
export function reduceSyncState(
  current: SyncStateSnapshot,
  event: SyncStateEvent,
): SyncStateSnapshot {
  if (current.state === "permission_lost") {
    return current;
  }

  switch (event.type) {
    case "permission_lost": {
      return {
        ...current,
        state: "permission_lost",
        writable: false,
        pendingCount: 0,
        inFlightOperationId: null,
        rejectedOperations: [],
        lastFailureCode: "permission_lost",
        lastFailureReason: event.reason,
        awareness: "disabled",
        halted: true,
      };
    }

    case "restored": {
      if (event.haltedReason === "permission_lost") {
        return {
          ...current,
          state: "permission_lost",
          writable: false,
          online: event.online,
          pendingCount: 0,
          inFlightOperationId: null,
          rejectedOperations: [],
          lastFailureCode: "permission_lost",
          lastFailureReason: "Persisted session halted after permission loss",
          awareness: "disabled",
          halted: true,
        };
      }
      const durableHeadSeq = Math.max(
        current.durableHeadSeq,
        safeNonNegative(event.durableHeadSeq),
      );
      const canonicalRevision = Math.max(
        current.canonicalRevision,
        safeNonNegative(event.canonicalRevision),
      );
      const pendingCount = safeNonNegative(event.pendingCount);
      const rejectedOperations = mergeRejected([], event.rejectedOperations);
      const halted =
        event.haltedReason === "epoch_changed" || event.haltedReason === "storage_error";
      const writable = halted ? false : event.writable;
      const state = resolveHealthyState({
        online: event.online,
        pendingCount,
        rejectedCount: rejectedOperations.length,
        halted,
        canonicalRevision,
        indexingRevision: current.indexingRevision,
        indexedRevision: current.indexedRevision,
      });
      return {
        ...current,
        state,
        online: event.online,
        writable,
        durableHeadSeq,
        canonicalRevision,
        pendingCount,
        inFlightOperationId: null,
        rejectedOperations,
        lastFailureCode:
          event.haltedReason ??
          (rejectedOperations.length > 0 ? rejectedOperations[0].code : current.lastFailureCode),
        lastFailureReason:
          event.haltedReason === "epoch_changed"
            ? "Epoch changed; explicit recovery required"
            : event.haltedReason === "storage_error"
              ? "Persistent outbox storage failure"
              : rejectedOperations.length > 0
                ? rejectedOperations[0].reason
                : current.lastFailureReason,
        awareness: halted ? "disabled" : current.awareness,
        halted,
      };
    }

    case "operation_enqueued": {
      if (current.halted) return current;
      const pendingCount = safeNonNegative(event.pendingCount);
      const state = resolveHealthyState({
        online: current.online,
        pendingCount,
        rejectedCount: current.rejectedOperations.length,
        halted: current.halted,
        canonicalRevision: current.canonicalRevision,
        indexingRevision: current.indexingRevision,
        indexedRevision: current.indexedRevision,
        reconnecting: current.state === "reconnecting",
      });
      return {
        ...current,
        state,
        pendingCount,
      };
    }

    case "flush_started": {
      if (current.halted) return current;
      return {
        ...current,
        inFlightOperationId: event.operationId,
        state:
          current.rejectedOperations.length > 0
            ? "failed"
            : current.online
              ? "local_pending"
              : current.state,
      };
    }

    case "operation_acked": {
      const durableHeadSeq = Math.max(
        current.durableHeadSeq,
        safeNonNegative(event.receipt.serverSeq),
      );
      const canonicalRevision = Math.max(
        current.canonicalRevision,
        safeNonNegative(event.receipt.canonicalRevision),
      );
      const pendingCount = safeNonNegative(event.remainingPending);
      const indexingRevision =
        event.receipt.indexingState === "indexing"
          ? Math.max(current.indexingRevision ?? 0, canonicalRevision)
          : current.indexingRevision;
      const state = resolveHealthyState({
        online: current.online,
        pendingCount,
        rejectedCount: current.rejectedOperations.length,
        halted: current.halted,
        canonicalRevision,
        indexingRevision,
        indexedRevision: current.indexedRevision,
        reconnecting: current.state === "reconnecting",
      });
      return {
        ...current,
        state,
        durableHeadSeq,
        canonicalRevision,
        indexingRevision,
        pendingCount,
        inFlightOperationId:
          current.inFlightOperationId === event.receipt.operationId
            ? null
            : current.inFlightOperationId,
      };
    }

    case "operation_retryable_failure": {
      if (current.halted) return current;
      const online = !event.offline;
      const state: SyncLifecycleState =
        current.rejectedOperations.length > 0
          ? "failed"
          : event.offline
            ? "offline"
            : "reconnecting";
      return {
        ...current,
        state,
        online,
        inFlightOperationId: null,
        lastFailureReason: event.reason,
      };
    }

    case "operation_rejected": {
      if (event.rejected.code === "permission_lost") {
        return reduceSyncState(current, {
          type: "permission_lost",
          reason: event.rejected.reason,
        });
      }
      const rejectedOperations = mergeRejected(current.rejectedOperations, [event.rejected]);
      const canonicalRevision =
        event.rejected.canonicalRevision !== undefined
          ? Math.max(current.canonicalRevision, safeNonNegative(event.rejected.canonicalRevision))
          : current.canonicalRevision;
      const halted = current.halted || event.halt || event.rejected.code === "epoch_changed";
      return {
        ...current,
        state: "failed",
        writable: halted ? false : current.writable,
        canonicalRevision,
        pendingCount: safeNonNegative(event.remainingPending),
        inFlightOperationId:
          current.inFlightOperationId === event.rejected.operation.operationId
            ? null
            : current.inFlightOperationId,
        rejectedOperations,
        lastFailureCode: event.rejected.code,
        lastFailureReason: event.rejected.reason,
        halted,
      };
    }

    case "rejected_acknowledged": {
      const remaining = current.rejectedOperations.filter(
        (item) => item.operation.operationId !== event.operationId,
      );
      if (remaining.length === current.rejectedOperations.length) return current;
      const state = resolveHealthyState({
        online: current.online,
        pendingCount: current.pendingCount,
        rejectedCount: remaining.length,
        halted: current.halted,
        canonicalRevision: current.canonicalRevision,
        indexingRevision: current.indexingRevision,
        indexedRevision: current.indexedRevision,
      });
      return {
        ...current,
        state,
        rejectedOperations: remaining,
        lastFailureCode:
          remaining.length > 0
            ? remaining[0].code
            : current.halted
              ? current.lastFailureCode
              : null,
        lastFailureReason:
          remaining.length > 0
            ? remaining[0].reason
            : current.halted
              ? current.lastFailureReason
              : null,
      };
    }

    case "canonical_advanced": {
      const durableHeadSeq = Math.max(current.durableHeadSeq, safeNonNegative(event.serverSeq));
      const canonicalRevision = Math.max(
        current.canonicalRevision,
        safeNonNegative(event.canonicalRevision),
      );
      return {
        ...current,
        durableHeadSeq,
        canonicalRevision,
      };
    }

    case "indexing_started": {
      const revision = safeNonNegative(event.revision);
      const indexingRevision = Math.max(current.indexingRevision ?? 0, revision);
      const state = resolveHealthyState({
        online: current.online,
        pendingCount: current.pendingCount,
        rejectedCount: current.rejectedOperations.length,
        halted: current.halted,
        canonicalRevision: current.canonicalRevision,
        indexingRevision,
        indexedRevision: current.indexedRevision,
        reconnecting: current.state === "reconnecting",
      });
      return {
        ...current,
        state,
        indexingRevision,
      };
    }

    case "indexing_completed": {
      const revision = safeNonNegative(event.revision);
      const indexedRevision = Math.max(current.indexedRevision ?? 0, revision);
      const state = resolveHealthyState({
        online: current.online,
        pendingCount: current.pendingCount,
        rejectedCount: current.rejectedOperations.length,
        halted: current.halted,
        canonicalRevision: current.canonicalRevision,
        indexingRevision: current.indexingRevision,
        indexedRevision,
        reconnecting: current.state === "reconnecting",
      });
      return {
        ...current,
        state,
        indexedRevision,
      };
    }

    case "network_offline": {
      if (current.halted || current.rejectedOperations.length > 0) {
        return { ...current, online: false, inFlightOperationId: null };
      }
      return {
        ...current,
        state: "offline",
        online: false,
        inFlightOperationId: null,
      };
    }

    case "reconnect_started": {
      if (current.halted || current.rejectedOperations.length > 0) {
        return current;
      }
      return {
        ...current,
        state: "reconnecting",
      };
    }

    case "reconnected": {
      if (current.halted) {
        return { ...current, online: true };
      }
      const writable = event.writable !== undefined ? event.writable : current.writable;
      const state = resolveHealthyState({
        online: true,
        pendingCount: current.pendingCount,
        rejectedCount: current.rejectedOperations.length,
        halted: current.halted,
        canonicalRevision: current.canonicalRevision,
        indexingRevision: current.indexingRevision,
        indexedRevision: current.indexedRevision,
      });
      return {
        ...current,
        state,
        online: true,
        writable,
      };
    }

    case "epoch_changed": {
      const canonicalRevision =
        event.canonicalRevision !== undefined
          ? Math.max(current.canonicalRevision, safeNonNegative(event.canonicalRevision))
          : current.canonicalRevision;
      const rejectedOperations = mergeRejected(
        current.rejectedOperations,
        event.rejectedOperations ?? [],
      );
      return {
        ...current,
        state: "failed",
        writable: false,
        canonicalRevision,
        pendingCount: 0,
        inFlightOperationId: null,
        rejectedOperations,
        lastFailureCode: "epoch_changed",
        lastFailureReason: event.reason,
        awareness: "disabled",
        halted: true,
      };
    }

    case "awareness_status": {
      if (current.halted && current.lastFailureCode === "epoch_changed") return current;
      return { ...current, awareness: safeAwarenessStatus(event.status) };
    }

    case "storage_failed": {
      return {
        ...current,
        state: "failed",
        writable: false,
        inFlightOperationId: null,
        lastFailureCode: "storage_error",
        lastFailureReason: event.reason,
        halted: true,
      };
    }
  }
}
