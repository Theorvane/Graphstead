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
