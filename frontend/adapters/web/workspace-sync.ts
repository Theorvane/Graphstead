/** Cross-tab workspace invalidation via BroadcastChannel and storage fallback.
 *  Messages carry identity and kind only; never values, bodies or drafts. */

export const WORKSPACE_SYNC_CHANNEL = "graphstead-workspace-sync";
export const WORKSPACE_SYNC_STORAGE_KEY = "graphstead:workspace-sync";

export type WorkspaceSyncKind =
  "item" | "schema" | "properties" | "catalog" | "notes" | "collections";

export interface WorkspaceSyncMessage {
  workspaceId: string;
  collectionId?: string | null;
  noteId?: string | null;
  kind: WorkspaceSyncKind;
  sender: string;
  tabId?: string;
  ts: number;
}

const SYNC_KINDS = new Set<string>([
  "item",
  "schema",
  "properties",
  "catalog",
  "notes",
  "collections",
]);

export function newSyncSender(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

const WORKSPACE_SYNC_TAB_ID = newSyncSender();

export function publishWorkspaceSync(
  message: {
    workspaceId: string;
    collectionId?: string | null;
    noteId?: string | null;
    kind: WorkspaceSyncKind;
  },
  sender: string = newSyncSender(),
): void {
  if (typeof window === "undefined") return;
  const full: WorkspaceSyncMessage = {
    ...message,
    sender,
    tabId: WORKSPACE_SYNC_TAB_ID,
    ts: Date.now(),
  };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      channel.postMessage(full);
      channel.close();
    }
  } catch {}
  try {
    const storage = window.localStorage;
    storage.setItem(WORKSPACE_SYNC_STORAGE_KEY, JSON.stringify(full));
    storage.removeItem(WORKSPACE_SYNC_STORAGE_KEY);
  } catch {}
}

function validMessage(data: unknown): data is WorkspaceSyncMessage {
  if (!data || typeof data !== "object") return false;
  const msg = data as Partial<WorkspaceSyncMessage>;
  return (
    typeof msg.workspaceId === "string" &&
    typeof msg.sender === "string" &&
    typeof msg.kind === "string" &&
    SYNC_KINDS.has(msg.kind) &&
    msg.tabId !== WORKSPACE_SYNC_TAB_ID
  );
}

export function subscribeWorkspaceSync(
  handler: (message: WorkspaceSyncMessage) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  let channel: BroadcastChannel | null = null;
  const onMessage = (event: MessageEvent) => {
    if (validMessage(event.data)) handler(event.data);
  };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      channel.onmessage = onMessage;
    }
  } catch {}
  const onStorage = (event: StorageEvent) => {
    if (event.key !== WORKSPACE_SYNC_STORAGE_KEY || !event.newValue) return;
    try {
      const data = JSON.parse(event.newValue);
      if (validMessage(data)) handler(data);
    } catch {}
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    try {
      channel?.close();
    } catch {}
  };
}
