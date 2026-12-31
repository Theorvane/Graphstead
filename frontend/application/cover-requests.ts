/** Cover request generations, cancellation and bounded batch resolution. */
import type { CoverResolveEntry, CoverResolveEntryRequest, CoversPort } from "../contracts/covers";

export const COVER_RESOLVE_BATCH_SIZE = 50;

export interface CoverRequestHandle {
  signal: AbortSignal;
  isCurrent: () => boolean;
}

/** One generation slot for mutually superseding cover requests. */
export function coverRequestGuard() {
  let generation = 0;
  let controller: AbortController | null = null;
  return {
    start(): CoverRequestHandle {
      controller?.abort();
      const active = new AbortController();
      controller = active;
      const current = ++generation;
      return {
        signal: active.signal,
        isCurrent: () => current === generation && !active.signal.aborted,
      };
    },
    cancel() {
      generation += 1;
      controller?.abort();
      controller = null;
    },
  };
}

export function freshCoverRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20,
  )}-${hex.slice(20)}`;
}

export function coverTargetKey(target: CoverResolveEntryRequest["target"]): string {
  if (target.kind === "note") return `note:${target.id}`;
  if (target.kind === "item") return `item:${target.collection_id}:${target.id}`;
  return `draft:${target.nonce}`;
}

/** Resolve up to 50 handles per request; deduplicates and ignores stale calls. */
export async function resolveCoverEntries(
  port: Pick<CoversPort, "resolve">,
  requests: CoverResolveEntryRequest[],
  signal?: AbortSignal,
  isCurrent: () => boolean = () => true,
): Promise<CoverResolveEntry[]> {
  const seen = new Set<string>();
  const unique: CoverResolveEntryRequest[] = [];
  for (const entry of requests) {
    const key = `${coverTargetKey(entry.target)}|${entry.cover}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  const out: CoverResolveEntry[] = [];
  for (let offset = 0; offset < unique.length; offset += COVER_RESOLVE_BATCH_SIZE) {
    if (signal?.aborted || !isCurrent()) break;
    const chunk = unique.slice(offset, offset + COVER_RESOLVE_BATCH_SIZE);
    const res = await port.resolve(chunk, signal);
    if (signal?.aborted || !isCurrent()) break;
    out.push(...(res.entries ?? []));
  }
  return out;
}
