import type {
  CollaborationHandle,
  CollaborationHandoff,
  PendingCollaboration,
} from "../contracts/collaboration-lifecycle";

interface PendingHandoff {
  cancel(): void;
  done: Promise<void>;
}

/** Owns cleanup and presentation ordering only. No identity verification,
 * connection factory, storage or application mount is supplied here.
 */
export class CollaborationLifecycle<Handle extends CollaborationHandle> {
  private generation = 0;
  private stopped = false;
  private visible: Handle | null = null;
  private pending: PendingHandoff | null = null;
  private barrier: Promise<void> = Promise.resolve();
  private retired = new WeakMap<Handle, Promise<void>>();

  constructor(private readonly changed: (handle: Handle | null) => void) {}

  get current(): Handle | null {
    return this.visible;
  }

  private cleanup(handle: Handle): Promise<void> {
    const existing = this.retired.get(handle);
    if (existing) return existing;
    let closeFailed = false;
    try {
      handle.close();
    } catch {
      closeFailed = true;
    }
    let invalidation: Promise<void>;
    try {
      // Invoke before any await so readable state is cleared immediately.
      invalidation = handle.invalidate();
    } catch {
      invalidation = Promise.reject(new Error("Collaboration cleanup failed"));
    }
    const done = Promise.resolve(invalidation).then(
      () => {
        if (closeFailed) throw new Error("Collaboration cleanup failed");
      },
      () => {
        throw new Error("Collaboration cleanup failed");
      },
    );
    const guarded = done.catch(() => {
      this.stopped = true;
      throw new Error("Collaboration cleanup failed");
    });
    this.retired.set(handle, guarded);
    return guarded;
  }

  private detach(): Promise<void> {
    const visible = this.visible;
    const pending = this.pending;
    this.visible = null;
    this.pending = null;
    let complete!: () => void;
    let fail!: () => void;
    const gate = new Promise<void>((resolve, reject) => {
      complete = resolve;
      fail = () => reject(new Error("Collaboration cleanup failed"));
    });
    // Install the gate before invoking host callbacks: a reentrant stop/replace
    // must not skip the cleanup that this detach is about to begin.
    const barrier = Promise.all([this.barrier, gate]).then(() => undefined);
    this.barrier = barrier;
    const work: Promise<void>[] = [];
    if (visible || pending) {
      try {
        this.changed(null);
      } catch {
        this.stopped = true;
        work.push(Promise.reject(new Error("Collaboration presentation failed")));
      }
    }
    if (pending) {
      try {
        pending.cancel();
      } catch {
        this.stopped = true;
        work.push(Promise.reject(new Error("Collaboration cancellation failed")));
      }
      work.push(pending.done);
    }
    if (visible) work.push(this.cleanup(visible));
    void Promise.all(work).then(complete, fail);
    return barrier;
  }

  async replace(start: () => PendingCollaboration<Handle>): Promise<CollaborationHandoff> {
    if (this.stopped) return "stopped";
    const generation = ++this.generation;
    try {
      await this.detach();
    } catch {
      this.stopped = true;
      throw new Error("Collaboration cleanup failed");
    }
    if (this.stopped) return "stopped";
    if (generation !== this.generation) return "superseded";
    let activation: PendingCollaboration<Handle>;
    try {
      activation = start();
    } catch {
      this.stopped = true;
      throw new Error("Collaboration activation failed");
    }
    const pending: PendingHandoff = {
      cancel: () => activation.cancel(),
      done: Promise.resolve(),
    };
    this.pending = pending;
    const result = this.finish(activation.ready, pending, generation);
    pending.done = result.then(() => undefined);
    // Teardown observes this bookkeeping promise independently of the caller's
    // result promise; do not create an unhandled rejection when no teardown runs.
    void pending.done.catch(() => undefined);
    return result;
  }

  private async finish(
    ready: Promise<Handle>,
    pending: PendingHandoff,
    generation: number,
  ): Promise<CollaborationHandoff> {
    let handle: Handle;
    try {
      handle = await ready;
    } catch {
      if (this.pending === pending) this.pending = null;
      if (this.stopped) return "stopped";
      if (generation !== this.generation) return "superseded";
      this.stopped = true;
      try {
        pending.cancel();
      } catch {
        // Still terminal; no handle was provided to invalidate directly.
      }
      throw new Error("Collaboration activation failed");
    }
    if (this.pending === pending) this.pending = null;
    if (this.stopped || generation !== this.generation) {
      await this.cleanup(handle);
      return this.stopped ? "stopped" : "superseded";
    }
    if (this.retired.has(handle)) {
      this.stopped = true;
      throw new Error("Retired collaboration handle");
    }
    this.visible = handle;
    try {
      this.changed(handle);
    } catch {
      await this.stop();
      throw new Error("Collaboration presentation failed");
    }
    if (this.stopped) return "stopped";
    if (generation !== this.generation) return "superseded";
    return "presented";
  }

  /** Logout/revoke/password/account switch: hide, cancel, close and begin
   * invalidation before the first await. Never reuse this coordinator afterward.
   * Completion includes pending ready settlement and stale-handle cleanup.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    await this.detach();
  }
}
