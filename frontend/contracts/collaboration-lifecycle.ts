/** Cleanup ports, not authorization capabilities. No account/scope strings can
 * authorize activation through this contract. Trusted composition owns that gate.
 */
export interface CollaborationHandle {
  /** Stop transport/listeners synchronously, even when invalidate later fails. */
  close(): void;
  /** Clear readable state synchronously before awaiting storage purge. */
  invalidate(): Promise<void>;
}

export interface PendingCollaboration<Handle extends CollaborationHandle> {
  ready: Promise<Handle>;
  /** Cancel work synchronously. ready must settle after cancellation; a late
   * success is quarantined and invalidated, never presented.
   * A factory may reenter lifecycle methods before returning this producer;
   * cancellation requested then is invoked once as soon as the hook is available.
   */
  cancel(): void;
}

export type CollaborationHandoff = "presented" | "superseded" | "stopped";
