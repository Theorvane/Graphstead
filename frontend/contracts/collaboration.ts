/** C1 is source text only. Presence and index completion are not wire capabilities. */
export type SyncPhase =
  "connecting" | "syncing" | "synced" | "offline" | "reconnecting" | "recovery" | "permission-lost";

export interface SyncStatus {
  phase: SyncPhase;
  pending: number;
  head: number;
  revision: number;
  writable: boolean;
  indexing: "unknown";
  presence: "unsupported";
}

export interface PendingOperation {
  operation: string;
  data: string;
}

export interface OfflineScope {
  account: string;
  workspace: string;
  note: string;
  epoch: string;
}

export interface ReplicaRecord {
  scope: OfflineScope;
  snapshot: string;
  pending: PendingOperation[];
  head: number;
}

/** Future trusted composition port. No implementation exists in the HTTP app.
 * Scope strings alone MUST NOT be accepted as authorization. Every call must
 * resolve a fresh server-authenticated identity and current note permission.
 */
export interface OfflineAuthorization {
  check(scope: OfflineScope): Promise<boolean>;
  consented(scope: OfflineScope): boolean;
}

export interface ReplicaPersistence {
  read(): Promise<ReplicaRecord | null>;
  write(record: ReplicaRecord): Promise<void>;
  purge(): Promise<void>;
}

export interface SourceEdit {
  from: number;
  to: number;
  insert: string;
}
