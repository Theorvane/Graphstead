import type {
  OfflineAuthorization,
  OfflineScope,
  ReplicaPersistence,
  ReplicaRecord,
} from "../../contracts/collaboration";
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
