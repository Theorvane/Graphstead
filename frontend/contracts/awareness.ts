/** Ephemeral awareness wire contract for issue #46 (graphstead-awareness-v1).
 *
 * Zero persistence: frames and participant state are in-memory only and are
 * never persisted to durable storage, the outbox, logs, analytics or notes.
 * Strict validation mirrors app/collaboration_awareness.py.
 */

export const AWARENESS_PROTOCOL = "graphstead-awareness-v1";
export const AWARENESS_SCHEMA_VERSION = 1;
export const AWARENESS_HEARTBEAT_MS = 10_000;
export const AWARENESS_MAX_SENDS_PER_SECOND = 4;
export const AWARENESS_RATE_WINDOW_MS = 1_000;
export const AWARENESS_MAX_TTL_MS = 30_000;
export const AWARENESS_SERVER_MAX_TTL_MS = 60_000;
export const AWARENESS_MAX_DISPLAY_NAME_CHARS = 64;
export const AWARENESS_MAX_DISPLAY_NAME_BYTES = 128;
export const AWARENESS_MAX_CRDT_CLIENT_ID = Number.MAX_SAFE_INTEGER;
export const AWARENESS_MAX_CRDT_CLOCK = 0x7fffffff;

export const AWARENESS_SAFE_PALETTE = [
  "coral",
  "amber",
  "teal",
  "cobalt",
  "plum",
  "olive",
  "crimson",
  "slate",
] as const;

export type AwarenessColor = (typeof AWARENESS_SAFE_PALETTE)[number];
export type AwarenessConnectionStatus = "disabled" | "connecting" | "live" | "disconnected";
export type AwarenessRoot = "body" | "title";
export type AwarenessAnchorKind = "item" | "start" | "end";
export type AwarenessAssoc = -1 | 0;

export const AWARENESS_ERROR_CODES = [
  "awareness_disabled",
  "unauthorized",
  "forbidden_viewer",
  "consent_required",
  "invalid_message",
  "protocol_mismatch",
  "epoch_changed",
  "capacity",
  "rate_limited",
] as const;

export type AwarenessErrorCode = (typeof AWARENESS_ERROR_CODES)[number];

export interface AwarenessItemAnchor {
  readonly kind: "item";
  readonly client: number;
  readonly clock: number;
  readonly assoc: AwarenessAssoc;
}

export interface AwarenessBoundaryAnchor {
  readonly kind: "start" | "end";
  readonly assoc: AwarenessAssoc;
}

export type AwarenessAnchor = AwarenessItemAnchor | AwarenessBoundaryAnchor;

export interface AwarenessSelection {
  readonly root: AwarenessRoot;
  readonly anchor: AwarenessAnchor;
  readonly head: AwarenessAnchor;
}

export interface AwarenessParticipant {
  readonly handle: string;
  readonly color: AwarenessColor;
  readonly selection: AwarenessSelection | null;
  readonly ttl_remaining_ms: number;
  readonly display_name?: string;
}

export interface AwarenessSnapshotFrame {
  readonly type: "awareness_snapshot";
  readonly version: 1;
  readonly epoch: string;
  readonly seq: number;
  readonly participants: readonly AwarenessParticipant[];
}

export interface AwarenessUpsertEvent {
  readonly type: "awareness_event";
  readonly version: 1;
  readonly epoch: string;
  readonly seq: number;
  readonly action: "upsert";
  readonly participant: AwarenessParticipant;
}

export interface AwarenessRemoveEvent {
  readonly type: "awareness_event";
  readonly version: 1;
  readonly epoch: string;
  readonly seq: number;
  readonly action: "remove";
  readonly handle: string;
}

export type AwarenessEventFrame = AwarenessUpsertEvent | AwarenessRemoveEvent;

export interface AwarenessErrorFrame {
  readonly type: "error";
  readonly code: AwarenessErrorCode;
}

export type AwarenessInboundFrame =
  AwarenessSnapshotFrame | AwarenessEventFrame | AwarenessErrorFrame;

export interface AwarenessActiveFrame {
  readonly type: "awareness";
  readonly version: 1;
  readonly epoch: string;
  readonly state: "active";
  readonly display_name?: string;
  readonly selection?: AwarenessSelection;
}

export interface AwarenessClearFrame {
  readonly type: "awareness";
  readonly version: 1;
  readonly epoch: string;
  readonly state: "clear";
}

export type AwarenessOutgoingFrame = AwarenessActiveFrame | AwarenessClearFrame;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HANDLE_RE = /^ah_[0-9a-f]{32}$/;
const FORBIDDEN_CATEGORY_RE = /\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStrictInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const isNonNegativeStrictInt = (value: unknown): value is number =>
  isStrictInt(value) && value >= 0;

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  for (const key of keys) if (!hasOwn(value, key)) return false;
  return true;
};

export function isCanonicalAwarenessUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isAwarenessErrorCode(value: unknown): value is AwarenessErrorCode {
  return typeof value === "string" && (AWARENESS_ERROR_CODES as readonly string[]).includes(value);
}

export function isAwarenessColor(value: unknown): value is AwarenessColor {
  return typeof value === "string" && (AWARENESS_SAFE_PALETTE as readonly string[]).includes(value);
}

/** Validate and normalize a chosen display name exactly like the server.
 * Never derives a name from an account identifier; invalid input is omitted.
 */
export function validateAwarenessDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  for (const char of value) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) return null;
    if (
      codePoint < 0x20 ||
      codePoint === 0x7f ||
      (codePoint >= 0x80 && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029 ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
    )
      return null;
    if (FORBIDDEN_CATEGORY_RE.test(char)) return null;
  }
  const cleaned = value.replace(/^ +| +$/g, "");
  if (!cleaned || !/\S/u.test(cleaned)) return null;
  if ([...cleaned].length > AWARENESS_MAX_DISPLAY_NAME_CHARS) return null;
  if (cleaned.includes("@")) return null;
  if (new TextEncoder().encode(cleaned).length > AWARENESS_MAX_DISPLAY_NAME_BYTES) return null;
  return cleaned;
}

function validateAwarenessAnchor(value: unknown): AwarenessAnchor | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const assoc = value.assoc;
  if (assoc !== -1 && assoc !== 0) return null;
  if (kind === "item") {
    if (!hasExactKeys(value, ["kind", "client", "clock", "assoc"])) return null;
    const client = value.client;
    const clock = value.clock;
    if (
      !isNonNegativeStrictInt(client) ||
      client > AWARENESS_MAX_CRDT_CLIENT_ID ||
      !isNonNegativeStrictInt(clock) ||
      clock > AWARENESS_MAX_CRDT_CLOCK
    )
      return null;
    return { kind: "item", client, clock, assoc };
  }
  if (kind === "start" || kind === "end") {
    if (!hasExactKeys(value, ["kind", "assoc"])) return null;
    return { kind, assoc };
  }
  return null;
}

export function validateAwarenessSelection(value: unknown): AwarenessSelection | null {
  if (!isRecord(value)) return null;
  if (!hasExactKeys(value, ["root", "anchor", "head"])) return null;
  const root = value.root;
  if (root !== "body" && root !== "title") return null;
  const anchor = validateAwarenessAnchor(value.anchor);
  const head = validateAwarenessAnchor(value.head);
  if (!anchor || !head) return null;
  return { root, anchor, head };
}

export function validateAwarenessParticipant(value: unknown): AwarenessParticipant | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length < 4 || keys.length > 5) return null;
  for (const key of keys) {
    if (!["handle", "color", "selection", "ttl_remaining_ms", "display_name"].includes(key))
      return null;
  }
  for (const required of ["handle", "color", "selection", "ttl_remaining_ms"]) {
    if (!hasOwn(value, required)) return null;
  }
  const handle = value.handle;
  if (typeof handle !== "string" || !HANDLE_RE.test(handle)) return null;
  const color = value.color;
  if (!isAwarenessColor(color)) return null;
  const rawSelection = value.selection;
  let selection: AwarenessSelection | null = null;
  if (rawSelection !== null) {
    selection = validateAwarenessSelection(rawSelection);
    if (!selection) return null;
  }
  const ttl = value.ttl_remaining_ms;
  if (!isNonNegativeStrictInt(ttl) || ttl > AWARENESS_SERVER_MAX_TTL_MS) return null;
  const participant: {
    handle: string;
    color: AwarenessColor;
    selection: AwarenessSelection | null;
    ttl_remaining_ms: number;
    display_name?: string;
  } = { handle, color, selection, ttl_remaining_ms: ttl };
  if (hasOwn(value, "display_name")) {
    const displayName = validateAwarenessDisplayName(value.display_name);
    if (displayName === null) return null;
    participant.display_name = displayName;
  }
  return participant;
}

export function validateAwarenessInboundFrame(value: unknown): AwarenessInboundFrame | null {
  if (!isRecord(value)) return null;
  const type = value.type;
  if (type === "error") {
    if (!hasExactKeys(value, ["type", "code"])) return null;
    const code = value.code;
    if (!isAwarenessErrorCode(code)) return null;
    return { type: "error", code };
  }
  if (type === "awareness_snapshot") {
    if (!hasExactKeys(value, ["type", "version", "epoch", "seq", "participants"])) return null;
    if (value.version !== AWARENESS_SCHEMA_VERSION) return null;
    const epoch = value.epoch;
    const seq = value.seq;
    if (!isCanonicalAwarenessUuid(epoch) || !isNonNegativeStrictInt(seq)) return null;
    if (!Array.isArray(value.participants) || value.participants.length > 64) return null;
    const participants: AwarenessParticipant[] = [];
    const handles = new Set<string>();
    for (const rawParticipant of value.participants) {
      const participant = validateAwarenessParticipant(rawParticipant);
      if (!participant || handles.has(participant.handle)) return null;
      handles.add(participant.handle);
      participants.push(participant);
    }
    return { type: "awareness_snapshot", version: 1, epoch, seq, participants };
  }
  if (type === "awareness_event") {
    if (value.version !== AWARENESS_SCHEMA_VERSION) return null;
    const epoch = value.epoch;
    const seq = value.seq;
    if (!isCanonicalAwarenessUuid(epoch) || !isNonNegativeStrictInt(seq)) return null;
    if (value.action === "upsert") {
      if (!hasExactKeys(value, ["type", "version", "epoch", "seq", "action", "participant"]))
        return null;
      const participant = validateAwarenessParticipant(value.participant);
      if (!participant) return null;
      return { type: "awareness_event", version: 1, epoch, seq, action: "upsert", participant };
    }
    if (value.action === "remove") {
      if (!hasExactKeys(value, ["type", "version", "epoch", "seq", "action", "handle"]))
        return null;
      const handle = value.handle;
      if (typeof handle !== "string" || !HANDLE_RE.test(handle)) return null;
      return { type: "awareness_event", version: 1, epoch, seq, action: "remove", handle };
    }
    return null;
  }
  return null;
}
