import type { SyncStatus } from "../../contracts/collaboration";
import { identifier } from "./collaboration-codec";
import { CollaborationSession } from "./collaboration-session";

/** Not a stock y-websocket provider. Browser cookie authentication, exact-origin
 * socket, fixed subprotocol and first-frame CSRF follow the C1 contract.
 */
export function connectCollaboration(options: {
  workspace: string;
  note: string;
  epoch: string;
  csrf: () => Promise<string>;
  changed: (status: SyncStatus) => void;
}): { session: CollaborationSession; invalidate: () => Promise<void>; close: () => void } {
  if (![options.workspace, options.note, options.epoch].every(identifier))
    throw new Error("Invalid collaboration route");
  const url = new URL(
    `/api/collaboration/${options.workspace}/${options.note}/ws`,
    window.location.origin,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let generation = 0;
  let attempts = 0;
  const close = () => {
    stopped = true;
    generation++;
    clearTimeout(retry);
    clearInterval(heartbeat);
    socket?.close();
    socket = null;
  };
  const session = new CollaborationSession({
    epoch: options.epoch,
    operationId: () => crypto.randomUUID(),
    send(frame) {
      if (socket?.readyState !== WebSocket.OPEN) throw new Error("Socket unavailable");
      try {
        if (socket.bufferedAmount + frame.length > 1024 * 1024) throw new Error("Socket capacity");
        socket.send(frame);
      } catch {
        socket.close(4000, "Reconnect required");
        throw new Error("Socket unavailable");
      }
    },
    changed(status) {
      if (status.phase === "permission-lost" || status.phase === "recovery") close();
      options.changed(status);
    },
    // Persistence deliberately absent: current APIs have no authenticated account identity.
  });
  const open = async () => {
    const current = ++generation;
    try {
      const csrf = await options.csrf();
      if (stopped || current !== generation) return;
      socket = new WebSocket(url, "graphstead-source-v1");
      const connection = socket;
      const active = () => !stopped && current === generation && connection === socket;
      connection.onopen = () => {
        if (!active()) return;
        session.connected(csrf);
        clearInterval(heartbeat);
        heartbeat = setInterval(() => {
          if (active() && connection.readyState === WebSocket.OPEN)
            connection.send('{"type":"ping"}');
        }, 15000);
      };
      connection.onmessage = (event) => {
        if (!active()) return;
        if (typeof event.data !== "string") {
          session.receive("invalid");
          return;
        }
        session.receive(event.data);
        if (session.status.phase === "synced") attempts = 0;
      };
      connection.onclose = (event) => {
        if (!active()) return;
        clearInterval(heartbeat);
        // Policy closes disclose no reliable distinction between expired session,
        // revoked access and other rejection. Purge visible data conservatively.
        if (event.code === 1008) {
          close();
          void session.invalidate();
          return;
        }
        schedule();
      };
    } catch (error) {
      if (!stopped && current === generation) {
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403) {
          close();
          void session.invalidate();
        } else schedule();
      }
    }
  };
  const schedule = () => {
    if (stopped) return;
    session.disconnected(true);
    clearTimeout(retry);
    const delay = Math.min(30000, 500 * 2 ** Math.min(attempts++, 6));
    retry = setTimeout(() => void open(), delay + Math.random() * 250);
  };
  void open();
  return {
    session,
    close,
    async invalidate() {
      close();
      await session.invalidate();
    },
  };
}
