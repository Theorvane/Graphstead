import type { AwarenessConnectionStatus } from "./awareness";
import type { OfflineScope } from "./collaboration";

export type OutboxScope = OfflineScope;

export type CollaborationRole = "owner" | "editor" | "viewer";

/** Explicit default-OFF feature flags. Awareness (#46) remains ephemeral-only
 * and never enters durable outbox persistence.
 */
export interface CollaborationFeatureFlags {
  readonly offlineOutboxEnabled: boolean;
  readonly multiTabLeaseEnabled: boolean;
  readonly awarenessEnabled: boolean;
}

export type FeatureGuardDenialCode =
  | "feature_disabled"
  | "awareness_blocked"
  | "read_only_viewer"
  | "write_forbidden"
  | "consent_required";

export type FeatureGuardDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: FeatureGuardDenialCode; readonly reason: string };

export interface FeatureAccessContext {
  readonly role: CollaborationRole;
  readonly writable: boolean;
  readonly consented: boolean;
}

export type AwarenessPublishContext = Pick<FeatureAccessContext, "role"> &
  Partial<Pick<FeatureAccessContext, "writable">>;

export interface CollaborationFeatureGuard {
  readonly flags: Readonly<CollaborationFeatureFlags>;
  canUseOfflineOutbox(context: FeatureAccessContext): FeatureGuardDecision;
  canEnqueueWrite(context: FeatureAccessContext): FeatureGuardDecision;
  canPublishAwareness(context: AwarenessPublishContext): FeatureGuardDecision;
  canUseMultiTabLease(): FeatureGuardDecision;
  assertWriteAllowed(context: FeatureAccessContext): void;
  assertAwarenessBlocked(context?: Pick<FeatureAccessContext, "role">): never;
}

/** Honest sync lifecycle states. Durable commit is distinct from indexing. */
export type SyncLifecycleState =
  | "local_pending"
  | "durable_committed"
  | "indexing"
  | "offline"
  | "reconnecting"
  | "permission_lost"
  | "failed";

export type OutboxEntryStatus = "pending" | "in_flight" | "rejected";

export type OutboxRejectionCode =
  | "epoch_changed"
  | "permission_lost"
  | "validation_failed"
  | "capacity_exceeded"
  | "conflict_requires_recovery"
  | "payload_conflict"
  | "unknown_rejection";

export type SyncFailureCode =
  OutboxRejectionCode | "storage_error" | "lease_conflict" | "protocol_error";

/** Lossless per-note operation with explicit idempotency key and monotonic sequence. */
export interface OutboxOperation {
  readonly operationId: string;
  readonly noteId: string;
  readonly epoch: string;
  readonly clientSeq: number;
  readonly baseRevision: number;
  /** Lossless base64-encoded binary update bytes; never normalized or re-parsed. */
  readonly payload: string;
  readonly payloadBytes: number;
  readonly createdAtMs: number;
}

export interface OutboxEntry {
  readonly operation: OutboxOperation;
  readonly status: OutboxEntryStatus;
  readonly attempts: number;
  readonly rejectionCode?: OutboxRejectionCode;
  readonly rejectionReason?: string;
  readonly rejectedAtMs?: number;
  readonly canonicalRevision?: number;
}

export interface OutboxAckReceipt {
  readonly operationId: string;
  readonly serverSeq: number;
  readonly canonicalRevision: number;
  readonly indexingState?: "pending" | "indexing" | "unknown";
}

export interface OutboxRecord {
  readonly version: 1;
  readonly scope: OutboxScope;
  readonly replicaId: string;
  readonly nextClientSeq: number;
  readonly committedServerSeq: number;
  readonly committedRevision: number;
  /** Lossless base64 canonical snapshot; never overwritten by unacked/rejected local ops. */
  readonly canonicalSnapshot: string;
  readonly entries: readonly OutboxEntry[];
  readonly receipts: readonly OutboxAckReceipt[];
  readonly haltedReason?: "permission_lost" | "epoch_changed" | "storage_error";
}

export interface RejectedOperationRecord {
  readonly operation: OutboxOperation;
  readonly code: OutboxRejectionCode;
  readonly reason: string;
  readonly rejectedAtMs: number;
  readonly canonicalRevision?: number;
}

export interface SyncStateSnapshot {
  readonly state: SyncLifecycleState;
  readonly epoch: string;
  readonly noteId: string;
  readonly writable: boolean;
  readonly online: boolean;
  readonly durableHeadSeq: number;
  readonly canonicalRevision: number;
  readonly indexingRevision: number | null;
  readonly indexedRevision: number | null;
  readonly pendingCount: number;
  readonly inFlightOperationId: string | null;
  readonly rejectedOperations: readonly RejectedOperationRecord[];
  readonly lastFailureCode: SyncFailureCode | null;
  readonly lastFailureReason: string | null;
  readonly awareness: AwarenessConnectionStatus;
  readonly halted: boolean;
}

export type SyncStateEvent =
  | {
      readonly type: "restored";
      readonly durableHeadSeq: number;
      readonly canonicalRevision: number;
      readonly pendingCount: number;
      readonly rejectedOperations: readonly RejectedOperationRecord[];
      readonly online: boolean;
      readonly writable: boolean;
      readonly haltedReason?: "permission_lost" | "epoch_changed" | "storage_error";
    }
  | { readonly type: "operation_enqueued"; readonly pendingCount: number }
  | { readonly type: "flush_started"; readonly operationId: string }
  | {
      readonly type: "operation_acked";
      readonly receipt: OutboxAckReceipt;
      readonly remainingPending: number;
    }
  | {
      readonly type: "operation_retryable_failure";
      readonly offline: boolean;
      readonly reason: string;
    }
  | {
      readonly type: "operation_rejected";
      readonly rejected: RejectedOperationRecord;
      readonly remainingPending: number;
      readonly halt: boolean;
    }
  | { readonly type: "rejected_acknowledged"; readonly operationId: string }
  | {
      readonly type: "canonical_advanced";
      readonly serverSeq: number;
      readonly canonicalRevision: number;
    }
  | { readonly type: "indexing_started"; readonly revision: number }
  | { readonly type: "indexing_completed"; readonly revision: number }
  | { readonly type: "network_offline" }
  | { readonly type: "reconnect_started" }
  | { readonly type: "reconnected"; readonly writable?: boolean }
  | {
      readonly type: "epoch_changed";
      readonly reason: string;
      readonly canonicalRevision?: number;
      readonly rejectedOperations?: readonly RejectedOperationRecord[];
    }
  | { readonly type: "permission_lost"; readonly reason: string }
  | { readonly type: "storage_failed"; readonly reason: string }
  | { readonly type: "awareness_status"; readonly status: AwarenessConnectionStatus };

/** Persistent outbox storage port. Implementations MUST enforce authorization,
 * consent, strict scope isolation and bounded capacity before reading or writing.
 */
export interface OutboxStoragePort {
  load(): Promise<OutboxRecord | null>;
  save(record: OutboxRecord): Promise<void>;
  /** Revocation/logout/consent withdrawal purges all records for this account. */
  purgeAccount(): Promise<void>;
  purgeReplica(): Promise<void>;
}

export type OutboxTransportOutcome =
  | { readonly kind: "acked"; readonly receipt: OutboxAckReceipt }
  | { readonly kind: "retryable_error"; readonly offline: boolean; readonly reason: string }
  | {
      readonly kind: "rejected";
      readonly code: OutboxRejectionCode;
      readonly reason: string;
      readonly canonicalRevision?: number;
    }
  | { readonly kind: "permission_lost"; readonly reason: string }
  | {
      readonly kind: "epoch_changed";
      readonly reason: string;
      readonly canonicalRevision?: number;
    };

export interface OutboxTransportPort {
  sendOperation(
    operation: OutboxOperation,
    leaseToken: string | null,
  ): Promise<OutboxTransportOutcome>;
}

export type TabInvalidationReason =
  "permission_lost" | "logout" | "epoch_changed" | "outbox_updated" | "purge";

/** Opaque cross-tab signal: MUST NEVER contain source, scopes, identities or credentials. */
export interface TabInvalidationEvent {
  readonly reason: TabInvalidationReason;
  readonly senderId: string;
  readonly seq: number;
}

export interface MultiTabLeaseHandle {
  readonly leaseId: string;
  readonly fencingToken: number;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
  isActive(nowMs?: number): boolean;
  release(): Promise<void>;
}

export type MultiTabLeaseResult =
  | { readonly acquired: true; readonly lease: MultiTabLeaseHandle }
  | { readonly acquired: false; readonly reason: "held_by_peer" | "closed" | "aborted" };

export type MultiTabCoordinationMode =
  "web-locks-and-broadcast" | "web-locks-only" | "broadcast-only" | "noop-fallback";

export interface MultiTabCoordinationPort {
  readonly mode: MultiTabCoordinationMode;
  tryAcquireFlushLease(resourceKey: string, ttlMs?: number): Promise<MultiTabLeaseResult>;
  onInvalidation(listener: (event: TabInvalidationEvent) => void): () => void;
  broadcastInvalidation(reason: TabInvalidationReason): void;
  close(): void;
}
