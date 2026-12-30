/** Serialized note-property change queue and conflict helpers. */

import type { PropertyDefinition } from "../contracts/properties";
import { preparePropertyValue } from "../domain/property-values";

export type NoteChangeResult =
  { ok: true; value: unknown; unchanged: boolean } | { ok: false; code: string };

export function prepareNoteChange(
  definition: PropertyDefinition,
  raw: unknown,
  baselineRaw: unknown,
  hasBaseline: boolean,
): NoteChangeResult {
  return preparePropertyValue(definition, raw, baselineRaw, hasBaseline);
}

export function patchForChange(propertyId: string, value: unknown): Record<string, unknown> {
  return { [propertyId]: value === null || value === undefined ? null : value };
}

/**
 * One serial queue per note. A later change captured against a stale revision
 * never jumps ahead of an earlier in-flight commit.
 */
export function createNotePropertyQueues() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    enqueue<T>(noteId: string, task: () => Promise<T>): Promise<T> {
      const previous = queues.get(noteId) ?? Promise.resolve();
      const run = previous.catch(() => undefined).then(task);
      queues.set(noteId, run);
      void run.finally(() => {
        if (queues.get(noteId) === run) queues.delete(noteId);
      });
      return run;
    },
    has(noteId: string): boolean {
      return queues.has(noteId);
    },
  };
}

export function isStalePropertiesError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? Number((error as { status?: unknown }).status) : 0;
  const raw =
    error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  return status === 409 && raw === "properties_changed";
}
