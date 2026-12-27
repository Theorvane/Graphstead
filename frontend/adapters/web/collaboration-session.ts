import * as Y from "yjs";
import type {
  PendingOperation,
  ReplicaPersistence,
  ReplicaRecord,
  SyncStatus,
} from "../../contracts/collaboration";
import { decodeBytes, encodeBytes, identifier } from "./collaboration-codec";
import { SourceReplica } from "./collaboration-source";

interface SnapshotBatch {
  head: number;
  parts: number;
  chunks: Uint8Array[];
  bytes: number;
}

export interface CollaborationSessionOptions {
  epoch: string;
  operationId: () => string;
  send: (frame: string) => void;
  changed: (status: SyncStatus) => void;
  /** Absent until authenticated identity/lifecycle integration exists. */
  persistence?: {
    port: ReplicaPersistence;
    record: (snapshot: string, pending: PendingOperation[], head: number) => ReplicaRecord;
  };
}

const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function exact(frame: Record<string, unknown>, fields: string[]): void {
  if (Object.keys(frame).sort().join() !== fields.sort().join()) throw new Error("Invalid frame");
}

/** Strict C1 state machine, independent of reconnect scheduling and the UI.
 * Sequential inbound processing preserves snapshot/ready ordering; ack never
 * substitutes for a server snapshot or establishes index completion.
 */
export class CollaborationSession {
  replica = new SourceReplica();
  private pending: PendingOperation[] = [];
  private batch: SnapshotBatch | null = null;
  private snapshotHead = -1;
  private caughtUp = false;
  private halted = false;
  private writes = Promise.resolve();
  private sent = new Set<string>();
  private receipts = new Map<string, { seq: number; revision: number }>();
  private readonly onUpdate: (update: Uint8Array, origin: unknown) => void;
  status: SyncStatus = {
    phase: "connecting",
    pending: 0,
    head: 0,
    revision: 0,
    writable: false,
    indexing: "unknown",
    presence: "unsupported",
  };

  constructor(private readonly options: CollaborationSessionOptions) {
    if (!identifier(options.epoch)) throw new Error("Invalid epoch");
    this.onUpdate = (update, origin) => {
      if (origin === this.replica.remoteOrigin) return;
      if (this.halted || !this.status.writable) {
        this.fail("recovery");
        return;
      }
      let operation: string;
      try {
        operation = options.operationId();
      } catch {
        this.fail("recovery");
        return;
      }
      const data = encodeBytes(update);
      if (
        !identifier(operation) ||
        this.receipts.has(operation) ||
        this.pending.some((entry) => entry.operation === operation) ||
        update.length > 384 * 1024 ||
        this.pending.length >= 128 ||
        this.pending.reduce((sum, entry) => sum + entry.data.length, data.length) > 1024 * 1024
      ) {
        this.fail("recovery");
        return;
      }
      this.pending.push({ operation, data });
      this.publish();
      void this.persist()
        .then(() => this.flush())
        .catch(() => this.fail("recovery"));
    };
    this.replica.doc.on("update", this.onUpdate);
  }

  private publish(): void {
    this.status = { ...this.status, pending: this.pending.length };
    if (!this.halted && this.caughtUp)
      this.status.phase =
        this.pending.length || this.snapshotHead < this.status.head ? "syncing" : "synced";
    this.options.changed({ ...this.status });
  }

  private async persist(): Promise<void> {
    const persistence = this.options.persistence;
    if (!persistence) return Promise.resolve();
    const record = persistence.record(
      encodeBytes(Y.encodeStateAsUpdate(this.replica.doc)),
      this.pending.map((operation) => ({ ...operation })),
      this.status.head,
    );
    this.writes = this.writes.then(() => {
      if (this.halted) throw new Error("Session halted");
      return persistence.port.write(record);
    });
    return this.writes;
  }

  async restore(): Promise<void> {
    if (this.halted || this.caughtUp || this.replica.body.length)
      throw new Error("Already started");
    const record = await this.options.persistence?.port.read();
    if (!record || this.halted) return;
    if (record.scope.epoch !== this.options.epoch) {
      this.fail("recovery");
      return;
    }
    this.replica.merge(decodeBytes(record.snapshot, 1024 * 1024));
    this.pending = record.pending.map((operation) => ({ ...operation }));
    this.status.head = record.head;
    this.publish();
  }

  connected(csrf: string): void {
    if (this.halted) return;
    this.caughtUp = false;
    this.batch = null;
    this.snapshotHead = -1;
    this.sent.clear();
    this.status.phase = "syncing";
    try {
      this.options.send(
        JSON.stringify({ type: "hello", protocol: 1, epoch: this.options.epoch, csrf }),
      );
    } catch {
      this.disconnected(true);
      return;
    }
    this.publish();
  }

  disconnected(reconnecting = false): void {
    if (this.halted) return;
    this.caughtUp = false;
    this.batch = null;
    this.sent.clear();
    this.status.phase = reconnecting ? "reconnecting" : "offline";
    // In-memory editing remains possible only after a writable authenticated ready.
    this.publish();
  }

  receive(raw: string): void {
    if (this.halted) return;
    try {
      if (raw.length > 512 * 1024) throw new Error("Frame capacity");
      const frame = JSON.parse(raw) as Record<string, unknown>;
      if (!frame || Array.isArray(frame) || typeof frame !== "object")
        throw new Error("Invalid frame");
      if (frame.type === "pong") {
        exact(frame, ["type"]);
        return;
      }
      if (frame.type === "error") {
        exact(frame, ["type", "code"]);
        if (frame.code === "unauthorized") void this.invalidate();
        else this.fail("recovery");
        return;
      }
      if (frame.epoch !== this.options.epoch) throw new Error("Epoch changed");
      if (frame.type === "snapshot") {
        exact(frame, ["type", "epoch", "head", "part", "parts", "data"]);
        if (
          !integer(frame.head) ||
          frame.head < this.status.head ||
          !integer(frame.part) ||
          !integer(frame.parts) ||
          frame.parts < 1 ||
          frame.parts > 32
        )
          throw new Error("Invalid snapshot");
        if (frame.part === 0) {
          if (this.batch) throw new Error("Interrupted snapshot");
          this.batch = { head: frame.head, parts: frame.parts, chunks: [], bytes: 0 };
          this.caughtUp = false;
          this.status.phase = "syncing";
          this.publish();
        }
        const batch = this.batch;
        if (
          !batch ||
          frame.head !== batch.head ||
          frame.parts !== batch.parts ||
          frame.part !== batch.chunks.length
        )
          throw new Error("Out-of-order snapshot");
        const chunk = decodeBytes(frame.data, 256 * 1024);
        batch.bytes += chunk.length;
        if (batch.bytes > 8 * 1024 * 1024) throw new Error("Snapshot capacity");
        batch.chunks.push(chunk);
        if (batch.chunks.length === batch.parts) {
          const update = new Uint8Array(batch.bytes);
          let offset = 0;
          for (const part of batch.chunks) {
            update.set(part, offset);
            offset += part.length;
          }
          this.replica.merge(update);
          this.snapshotHead = batch.head;
          this.batch = null;
        }
      } else if (frame.type === "ready") {
        exact(frame, ["type", "epoch", "head", "revision", "writable"]);
        if (
          this.batch ||
          frame.head !== this.snapshotHead ||
          !integer(frame.head) ||
          !integer(frame.revision) ||
          typeof frame.writable !== "boolean"
        )
          throw new Error("Ready without snapshot");
        this.status.head = frame.head;
        this.status.revision = frame.revision;
        this.status.writable = frame.writable;
        this.caughtUp = true;
        if (!frame.writable && this.pending.length) this.fail("recovery");
        else {
          this.publish();
          void this.persist()
            .then(() => this.flush())
            .catch(() => this.fail("recovery"));
        }
      } else if (frame.type === "ack") {
        exact(frame, ["type", "epoch", "operation", "seq", "revision"]);
        if (
          typeof frame.operation !== "string" ||
          !identifier(frame.operation) ||
          !integer(frame.seq) ||
          frame.seq < 1 ||
          !integer(frame.revision)
        )
          throw new Error("Invalid acknowledgement");
        const receipt = this.receipts.get(frame.operation);
        if (receipt) {
          if (receipt.seq !== frame.seq || receipt.revision !== frame.revision)
            throw new Error("Conflicting acknowledgement");
          return;
        }
        if (!this.sent.has(frame.operation)) throw new Error("Unknown acknowledgement");
        // A receipt may predate catch-up (lost ack/replay); never regress cursor.
        this.status.head = Math.max(this.status.head, frame.seq);
        this.status.revision = Math.max(this.status.revision, frame.revision);
        this.pending = this.pending.filter((operation) => operation.operation !== frame.operation);
        this.sent.delete(frame.operation);
        this.receipts.set(frame.operation, { seq: frame.seq, revision: frame.revision });
        if (this.receipts.size > 128) this.receipts.delete(this.receipts.keys().next().value!);
        this.publish();
        void this.persist().catch(() => this.fail("recovery"));
      } else throw new Error("Unsupported frame");
    } catch {
      this.fail("recovery");
    }
  }

  private flush(): void {
    if (!this.caughtUp || this.halted || !this.status.writable) return;
    try {
      for (const operation of this.pending) {
        if (this.sent.has(operation.operation)) continue;
        this.options.send(
          JSON.stringify({ type: "update", epoch: this.options.epoch, ...operation }),
        );
        this.sent.add(operation.operation);
      }
    } catch {
      this.disconnected(true);
    }
  }

  private fail(phase: "recovery" | "permission-lost"): void {
    if (this.status.phase === "permission-lost" && phase !== "permission-lost") return;
    this.halted = true;
    this.caughtUp = false;
    this.batch = null;
    this.status.phase = phase;
    this.status.writable = false;
    this.publish();
  }

  /** A local editor draft that cannot safely map to current source is not synced. */
  requireRecovery(): void {
    this.fail("recovery");
  }

  /** Called synchronously by logout/revoke/account-switch before awaiting purge.
   * Clearing memory prevents later export/replay. Purge failure remains an error
   * and the integration must deny subsequent offline access until resolved.
   */
  async invalidate(): Promise<void> {
    this.fail("permission-lost");
    this.replica.doc.off("update", this.onUpdate);
    this.replica.undo.clear();
    this.replica.doc.transact(() => {
      this.replica.body.delete(0, this.replica.body.length);
      this.replica.title.delete(0, this.replica.title.length);
    }, this.replica.remoteOrigin);
    this.replica.destroy();
    // Destroy alone retains Yjs structs on the object. Release the old replica
    // so current public state cannot encode deleted private source/history.
    this.replica = new SourceReplica();
    this.pending = [];
    this.sent.clear();
    this.receipts.clear();
    this.publish();
    await this.writes.catch(() => undefined);
    await this.options.persistence?.port.purge();
  }

  /** Epoch/rejection export needs a fresh trusted live permission check. */
  async exportRecovery(authorize: () => Promise<boolean>): Promise<string> {
    if (
      this.status.phase !== "recovery" ||
      !(await authorize()) ||
      this.status.phase !== "recovery"
    )
      throw new Error("Recovery authorization required");
    return this.replica.body.toString();
  }
}
