/** Application helpers for per-item serial queues, commit registration and schema staging. */

import type { CollectionField, PropertyDefinition } from "../contracts/properties";
import { cloneFieldOptions } from "../domain/property-values";

export type CommitRegistry = { current: Map<string, () => Promise<boolean>> };

/** Register every mounted editor's pending commit under a stable key. */
export function createCommitRegistry(): CommitRegistry {
  return { current: new Map() };
}

export async function flushCommitRegistry(registry: CommitRegistry, prefix = ""): Promise<boolean> {
  const tasks = [...registry.current.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, run]) => run());
  if (tasks.length === 0) return true;
  const results = await Promise.all(tasks);
  return results.every(Boolean);
}

/** One serial promise queue per item ID. */
export function createItemQueues() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    has(itemId: string): boolean {
      return queues.has(itemId);
    },
    get(itemId: string): Promise<unknown> | undefined {
      return queues.get(itemId);
    },
    set(itemId: string, run: Promise<unknown>): void {
      queues.set(itemId, run);
      void run.finally(() => {
        if (queues.get(itemId) === run) queues.delete(itemId);
      });
    },
    delete(itemId: string): void {
      queues.delete(itemId);
    },
  };
}

/** Immutable snapshot of a collection's schema for staged editor saves. */
export interface PropertySchemaSnapshot {
  properties: CollectionField[];
  rev: number;
  content_rev: number;
}

export interface PropertyCatalogSnapshot {
  rev: number;
  options: { value: string; color: string }[];
}

export function cloneFields(fields: CollectionField[]): CollectionField[] {
  return fields.map((field) => {
    const copy: CollectionField = { id: field.id, name: field.name, type: field.type };
    if (field.options) copy.options = cloneFieldOptions(field.options);
    return copy;
  });
}

export function cloneSchemaSnapshot(snapshot: PropertySchemaSnapshot): PropertySchemaSnapshot {
  return {
    properties: cloneFields(snapshot.properties),
    rev: snapshot.rev,
    content_rev: snapshot.content_rev,
  };
}

export function optionsAreEqual(
  a: readonly { value: string; color: string }[] | undefined,
  b: readonly { value: string; color: string }[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every(
    (opt, index) => opt.value === right[index].value && opt.color === right[index].color,
  );
}

export function schemaFieldsAreEqual(a: CollectionField[], b: CollectionField[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((field, index) => {
    const other = b[index];
    if (!other) return false;
    if (field.id !== other.id || field.name !== other.name || field.type !== other.type)
      return false;
    return optionsAreEqual(field.options, other.options);
  });
}

export function schemaSnapshotsDiffer(
  a: PropertySchemaSnapshot,
  b: PropertySchemaSnapshot,
): boolean {
  return (
    a.rev !== b.rev ||
    a.content_rev !== b.content_rev ||
    !schemaFieldsAreEqual(a.properties, b.properties)
  );
}

/** Candidate canonical field from a workspace definition (used when adding existing). */
export function fieldFromDefinition(definition: PropertyDefinition): CollectionField {
  const field: CollectionField = {
    id: definition.id,
    name: definition.name,
    type: definition.type,
  };
  if (definition.type === "select" || definition.type === "multi_select") {
    field.options = cloneFieldOptions(definition.options);
  }
  return field;
}
