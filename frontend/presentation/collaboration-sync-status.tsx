import React from "react";
import type { SyncStatus } from "../contracts/collaboration";

const labels: Record<SyncStatus["phase"], string> = {
  connecting: "Connecting",
  syncing: "Syncing",
  synced: "Synced",
  offline: "Offline",
  reconnecting: "Reconnecting",
  recovery: "Recovery required",
  "permission-lost": "Access ended",
};

/** Exported for M3 integration. No network-only or indexing-complete claim. */
export function CollaborationSyncStatus({ status }: { status: SyncStatus }) {
  return (
    <span role="status" aria-live="polite" lang="en" data-sync-state={status.phase}>
      {labels[status.phase]}
      {status.pending > 0 ? ` · ${status.pending} pending` : ""}
      {" · indexing unknown"}
      <span className="vh">
        {status.phase === "synced" ? "All local edits durably committed. " : ""}
        Search indexing status unknown. Presence unavailable.
      </span>
    </span>
  );
}
