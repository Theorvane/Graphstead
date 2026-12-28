import type {
  OfflineAuthorization,
  OfflineScope,
  ReplicaPersistence,
  ReplicaRecord,
} from "../../contracts/collaboration";
import type {
  OutboxAckReceipt,
  OutboxEntry,
  OutboxRecord,
  OutboxScope,
  OutboxStoragePort,
} from "../../contracts/collaboration-outbox";
import { decodeBytes, identifier } from "./collaboration-codec";

const MAX_RECORD = 2 * 1024 * 1024;
const MAX_DATABASE = 8 * 1024 * 1024;
const MAX_OPERATIONS = 128;
const key = (scope: OfflineScope) =>
  JSON.stringify([scope.account, scope.workspace, scope.note, scope.epoch]);

function validScope(scope: OfflineScope): boolean {
  return [scope.account, scope.workspace, scope.note, scope.epoch].every(identifier);
}

function validate(record: ReplicaRecord, scope: OfflineScope): number {
  if (
    !record ||
    Object.keys(record).sort().join() !== "head,pending,scope,snapshot" ||
    Object.keys(record.scope).sort().join() !== "account,epoch,note,workspace" ||
    key(record.scope) !== key(scope) ||
    !Number.isSafeInteger(record.head) ||
    record.head < 0 ||
    !Array.isArray(record.pending) ||
    record.pending.length > MAX_OPERATIONS
  )
    throw new Error("Invalid offline record");
  decodeBytes(record.snapshot, 1024 * 1024);
  const ids = new Set<string>();
  for (const operation of record.pending) {
    if (
      Object.keys(operation).sort().join() !== "data,operation" ||
      !identifier(operation.operation) ||
      ids.has(operation.operation)
    )
      throw new Error("Invalid offline operation");
    ids.add(operation.operation);
    decodeBytes(operation.data, 384 * 1024);
  }
  const size = new TextEncoder().encode(JSON.stringify(record)).length;
  if (size > MAX_RECORD) throw new Error("Offline capacity exceeded");
  return size;
}

/** Not wired into the app: no production OfflineAuthorization implementation
 * exists. A persistent adapter is instantiated only by a future trusted root.
 * One record per replica avoids one tab replacing another tab's unacked queue.
 */
export class IndexedDbOutbox implements ReplicaPersistence {
  private blocked = false;
  private readonly recordKey: string;
  constructor(
    private readonly scope: OfflineScope,
    private readonly replicaId: string,
    private readonly authorization: OfflineAuthorization,
    private readonly factory: IDBFactory = indexedDB,
  ) {
    if (!validScope(scope) || !identifier(replicaId)) throw new Error("Invalid offline scope");
    this.scope = Object.freeze({ ...scope });
    this.recordKey = `${key(scope)}:${replicaId}`;
  }

  private active(): boolean {
    return !this.blocked && this.authorization.consented(this.scope);
  }

  private async deny(): Promise<never> {
    await this.purge();
    throw new Error("Offline authorization required");
  }

  private async allowed(): Promise<void> {
    if (!this.active()) return this.deny();
    const authorized = await this.authorization.check(this.scope);
    // Authorization may have started before purge/consent withdrawal. Its stale
    // success must never undo this adapter's terminal invalidation.
    if (!authorized || !this.active()) return this.deny();
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      let abandoned = false;
      const fail = (message: string) => {
        abandoned = true;
        clearTimeout(deadline);
        reject(new Error(message));
      };
      const deadline = setTimeout(() => fail("Offline storage timed out"), 5000);
      let request: IDBOpenDBRequest;
      try {
        request = this.factory.open("graphstead-source-cache-v1", 1);
      } catch {
        fail("Offline storage unavailable");
        return;
      }
      request.onupgradeneeded = () => request.result.createObjectStore("replicas");
      request.onerror = () => fail("Offline storage unavailable");
      request.onblocked = () => fail("Offline storage blocked");
      request.onsuccess = () => {
        clearTimeout(deadline);
        const db = request.result;
        if (abandoned) {
          db.close();
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }

  private async transaction<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore, set: (result: T) => void) => void,
  ): Promise<T> {
    const db = await this.open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction("replicas", mode);
        let result: T;
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () => reject(new Error("Offline storage failed"));
        try {
          action(tx.objectStore("replicas"), (value) => (result = value));
        } catch {
          tx.abort();
        }
      });
    } finally {
      db.close();
    }
  }

  async read(): Promise<ReplicaRecord | null> {
    await this.allowed();
    const record = await this.transaction<ReplicaRecord | null>("readonly", (store, set) => {
      const request = store.get(this.recordKey);
      request.onsuccess = () => set(request.result ?? null);
    });
    await this.allowed();
    // allowed() itself is awaited: recheck synchronously after that final yield,
    // with no further await between this check and releasing plaintext.
    if (!this.active()) return this.deny();
    if (record) validate(record, this.scope);
    return record;
  }

  async write(record: ReplicaRecord): Promise<void> {
    const stableRecord = structuredClone(record);
    const size = validate(stableRecord, this.scope);
    await this.allowed();
    try {
      await this.transaction<void>("readwrite", (store) => {
        const request = store.openCursor();
        let total = size;
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            if (cursor.key !== this.recordKey)
              total += new TextEncoder().encode(JSON.stringify(cursor.value)).length;
            if (total > MAX_DATABASE || !this.active()) {
              store.transaction.abort();
              return;
            }
            cursor.continue();
          } else if (!this.active()) store.transaction.abort();
          else store.put(stableRecord, this.recordKey);
        };
      });
    } catch (error) {
      // A revoked/withdrawn write can abort after open()/cursor awaits. Purge
      // earlier account records as well, rather than leaving retained plaintext.
      if (!this.active()) return this.deny();
      throw error;
    }
    await this.allowed();
    if (!this.active()) return this.deny();
  }

  /** Revocation purges all replicas for the account, not just this note/tab. */
  async purge(): Promise<void> {
    this.blocked = true;
    await this.transaction<void>("readwrite", (store) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as ReplicaRecord;
        if (record?.scope?.account === this.scope.account) cursor.delete();
        cursor.continue();
      };
    });
  }
}

const VALID_ENTRY_STATUSES = new Set(["pending", "in_flight", "rejected"]);
const VALID_REJECTION_CODES = new Set([
  "epoch_changed",
  "permission_lost",
  "validation_failed",
  "capacity_exceeded",
  "conflict_requires_recovery",
  "payload_conflict",
  "unknown_rejection",
]);
const VALID_HALTED_REASONS = new Set(["permission_lost", "epoch_changed", "storage_error"]);

/** Validate schema, per-note/epoch binding, monotonic sequence ordering,
 * idempotency key uniqueness, exact base64 byte lengths and byte budgets.
 */
export function validateOutboxRecord(
  record: OutboxRecord,
  scope: OutboxScope,
  replicaId: string,
): number {
  if (
    !record ||
    typeof record !== "object" ||
    record.version !== 1 ||
    !record.scope ||
    Object.keys(record.scope).sort().join() !== "account,epoch,note,workspace" ||
    key(record.scope) !== key(scope) ||
    record.replicaId !== replicaId ||
    !identifier(replicaId) ||
    !Number.isSafeInteger(record.nextClientSeq) ||
    record.nextClientSeq < 1 ||
    !Number.isSafeInteger(record.committedServerSeq) ||
    record.committedServerSeq < 0 ||
    !Number.isSafeInteger(record.committedRevision) ||
    record.committedRevision < 0 ||
    typeof record.canonicalSnapshot !== "string" ||
    !Array.isArray(record.entries) ||
    record.entries.length > MAX_OPERATIONS ||
    !Array.isArray(record.receipts) ||
    record.receipts.length > MAX_OPERATIONS
  ) {
    throw new Error("Invalid outbox record");
  }

  if (record.haltedReason !== undefined && !VALID_HALTED_REASONS.has(record.haltedReason)) {
    throw new Error("Invalid outbox halted reason");
  }

  if (record.canonicalSnapshot.length > 0) {
    decodeBytes(record.canonicalSnapshot, 1024 * 1024);
  }

  const seenOperations = new Set<string>();
  let previousClientSeq = 0;
  for (const entry of record.entries as readonly OutboxEntry[]) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !VALID_ENTRY_STATUSES.has(entry.status) ||
      !Number.isSafeInteger(entry.attempts) ||
      entry.attempts < 0
    ) {
      throw new Error("Invalid outbox entry");
    }
    if (entry.rejectionCode !== undefined && !VALID_REJECTION_CODES.has(entry.rejectionCode)) {
      throw new Error("Invalid outbox rejection code");
    }
    const op = entry.operation;
    if (
      !op ||
      typeof op !== "object" ||
      !identifier(op.operationId) ||
      seenOperations.has(op.operationId) ||
      op.noteId !== scope.note ||
      op.epoch !== scope.epoch ||
      !Number.isSafeInteger(op.clientSeq) ||
      op.clientSeq <= previousClientSeq ||
      !Number.isSafeInteger(op.baseRevision) ||
      op.baseRevision < 0 ||
      !Number.isSafeInteger(op.payloadBytes) ||
      op.payloadBytes < 0 ||
      !Number.isSafeInteger(op.createdAtMs) ||
      op.createdAtMs < 0
    ) {
      throw new Error("Invalid outbox operation");
    }
    const decoded = decodeBytes(op.payload, 384 * 1024);
    if (decoded.length !== op.payloadBytes) {
      throw new Error("Outbox payload byte length mismatch");
    }
    seenOperations.add(op.operationId);
    previousClientSeq = op.clientSeq;
  }

  if (record.nextClientSeq <= previousClientSeq) {
    throw new Error("Outbox nextClientSeq regressed");
  }

  const seenReceipts = new Set<string>();
  for (const receipt of record.receipts as readonly OutboxAckReceipt[]) {
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !identifier(receipt.operationId) ||
      seenReceipts.has(receipt.operationId) ||
      !Number.isSafeInteger(receipt.serverSeq) ||
      receipt.serverSeq < 1 ||
      !Number.isSafeInteger(receipt.canonicalRevision) ||
      receipt.canonicalRevision < 0
    ) {
      throw new Error("Invalid outbox receipt");
    }
    seenReceipts.add(receipt.operationId);
  }

  const size = new TextEncoder().encode(JSON.stringify(record)).length;
  if (size > MAX_RECORD) throw new Error("Outbox record capacity exceeded");
  return size;
}

/** Persistent IndexedDB implementation of OutboxStoragePort.
 * Not mounted in application composition until verified identity/lifecycle gates land.
 */
export class IndexedDbOutboxStorage implements OutboxStoragePort {
  private blocked = false;
  private readonly recordKey: string;
  private readonly scope: Readonly<OutboxScope>;

  constructor(
    scope: OutboxScope,
    private readonly replicaId: string,
    private readonly authorization: OfflineAuthorization,
    private readonly factory: IDBFactory = indexedDB,
    private readonly databaseName = "graphstead-source-outbox-v1",
    private readonly maxDatabaseBytes = MAX_DATABASE,
  ) {
    if (!validScope(scope) || !identifier(replicaId)) {
      throw new Error("Invalid offline outbox scope");
    }
    this.scope = Object.freeze({ ...scope });
    this.recordKey = `${key(scope)}:${replicaId}`;
  }

  private active(): boolean {
    return !this.blocked && this.authorization.consented(this.scope);
  }

  private async deny(): Promise<never> {
    await this.purgeAccount();
    throw new Error("Offline authorization required");
  }

  private async allowed(): Promise<void> {
    if (!this.active()) return this.deny();
    const authorized = await this.authorization.check(this.scope);
    if (!authorized || !this.active()) return this.deny();
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      let abandoned = false;
      const fail = (message: string) => {
        abandoned = true;
        clearTimeout(deadline);
        reject(new Error(message));
      };
      const deadline = setTimeout(() => fail("Offline storage timed out"), 5000);
      let request: IDBOpenDBRequest;
      try {
        request = this.factory.open(this.databaseName, 1);
      } catch {
        fail("Offline storage unavailable");
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("outbox")) {
          request.result.createObjectStore("outbox");
        }
      };
      request.onerror = () => fail("Offline storage unavailable");
      request.onblocked = () => fail("Offline storage blocked");
      request.onsuccess = () => {
        clearTimeout(deadline);
        const db = request.result;
        if (abandoned) {
          db.close();
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }

  private async transaction<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore, set: (result: T) => void) => void,
  ): Promise<T> {
    const db = await this.open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction("outbox", mode);
        let result: T;
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () => reject(new Error("Offline storage failed"));
        try {
          action(tx.objectStore("outbox"), (value) => {
            result = value;
          });
        } catch {
          tx.abort();
        }
      });
    } finally {
      db.close();
    }
  }

  async load(): Promise<OutboxRecord | null> {
    await this.allowed();
    const record = await this.transaction<OutboxRecord | null>("readonly", (store, set) => {
      const request = store.get(this.recordKey);
      request.onsuccess = () => set((request.result as OutboxRecord | undefined) ?? null);
    });
    await this.allowed();
    if (!this.active()) return this.deny();
    if (record) {
      validateOutboxRecord(record, this.scope, this.replicaId);
      return structuredClone(record);
    }
    return null;
  }

  async save(record: OutboxRecord): Promise<void> {
    const stable = structuredClone(record);
    const size = validateOutboxRecord(stable, this.scope, this.replicaId);
    await this.allowed();
    try {
      await this.transaction<void>("readwrite", (store) => {
        const request = store.openCursor();
        let total = size;
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            if (cursor.key !== this.recordKey) {
              total += new TextEncoder().encode(JSON.stringify(cursor.value)).length;
            }
            if (total > this.maxDatabaseBytes || !this.active()) {
              store.transaction.abort();
              return;
            }
            cursor.continue();
          } else if (!this.active()) {
            store.transaction.abort();
          } else {
            store.put(stable, this.recordKey);
          }
        };
      });
    } catch (error) {
      if (!this.active()) return this.deny();
      throw error;
    }
    await this.allowed();
    if (!this.active()) return this.deny();
  }

  async purgeAccount(): Promise<void> {
    this.blocked = true;
    await this.transaction<void>("readwrite", (store) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as OutboxRecord;
        if (record?.scope?.account === this.scope.account) cursor.delete();
        cursor.continue();
      };
    });
  }

  async purgeReplica(): Promise<void> {
    await this.transaction<void>("readwrite", (store) => {
      store.delete(this.recordKey);
    });
  }
}

/** Deterministic backing store shared across InMemoryOutboxStorage instances
 * to simulate reload, crash recovery, multi-replica isolation and account purge.
 */
export class InMemoryOutboxStore {
  readonly records = new Map<string, OutboxRecord>();
  failNextLoadError: Error | null = null;
  failNextSaveError: Error | null = null;
  onBeforeSave?: (recordKey: string, record: OutboxRecord) => void;

  totalBytesExcluding(excludedKey: string): number {
    let total = 0;
    for (const [recordKey, value] of this.records) {
      if (recordKey === excludedKey) continue;
      total += new TextEncoder().encode(JSON.stringify(value)).length;
    }
    return total;
  }
}

/** Deterministic in-memory OutboxStoragePort fake using the exact same
 * validation, authorization double-gates and byte budgets as IndexedDbOutboxStorage.
 */
export class InMemoryOutboxStorage implements OutboxStoragePort {
  private blocked = false;
  private readonly recordKey: string;
  private readonly scope: Readonly<OutboxScope>;

  constructor(
    scope: OutboxScope,
    private readonly replicaId: string,
    private readonly authorization: OfflineAuthorization,
    private readonly backing: InMemoryOutboxStore = new InMemoryOutboxStore(),
    private readonly maxDatabaseBytes = MAX_DATABASE,
  ) {
    if (!validScope(scope) || !identifier(replicaId)) {
      throw new Error("Invalid offline outbox scope");
    }
    this.scope = Object.freeze({ ...scope });
    this.recordKey = `${key(scope)}:${replicaId}`;
  }

  private active(): boolean {
    return !this.blocked && this.authorization.consented(this.scope);
  }

  private async deny(): Promise<never> {
    await this.purgeAccount();
    throw new Error("Offline authorization required");
  }

  private async allowed(): Promise<void> {
    if (!this.active()) return this.deny();
    const authorized = await this.authorization.check(this.scope);
    if (!authorized || !this.active()) return this.deny();
  }

  async load(): Promise<OutboxRecord | null> {
    await this.allowed();
    if (this.backing.failNextLoadError) {
      const error = this.backing.failNextLoadError;
      this.backing.failNextLoadError = null;
      throw error;
    }
    const stored = this.backing.records.get(this.recordKey) ?? null;
    await this.allowed();
    if (!this.active()) return this.deny();
    if (stored) {
      validateOutboxRecord(stored, this.scope, this.replicaId);
      return structuredClone(stored);
    }
    return null;
  }

  async save(record: OutboxRecord): Promise<void> {
    const stable = structuredClone(record);
    const size = validateOutboxRecord(stable, this.scope, this.replicaId);
    await this.allowed();
    if (this.backing.failNextSaveError) {
      const error = this.backing.failNextSaveError;
      this.backing.failNextSaveError = null;
      throw error;
    }
    if (this.backing.totalBytesExcluding(this.recordKey) + size > this.maxDatabaseBytes) {
      throw new Error("Outbox database capacity exceeded");
    }
    if (!this.active()) return this.deny();
    this.backing.onBeforeSave?.(this.recordKey, stable);
    this.backing.records.set(this.recordKey, stable);
    await this.allowed();
    if (!this.active()) return this.deny();
  }

  async purgeAccount(): Promise<void> {
    this.blocked = true;
    for (const [recordKey, record] of this.backing.records) {
      if (record.scope.account === this.scope.account) {
        this.backing.records.delete(recordKey);
      }
    }
  }

  async purgeReplica(): Promise<void> {
    this.backing.records.delete(this.recordKey);
  }
}
