/** Immutable note-template command snapshots using injected request IDs. */

import type {
  NoteTemplateApplyBody,
  NoteTemplateCreateBody,
  NoteTemplateDeleteBody,
  NoteTemplateDuplicateBody,
  NoteTemplateFields,
  NoteTemplateUpdateBody,
  NoteTemplatesPort,
  TemplateApplyReceipt,
  TemplateDeleteReceipt,
  TemplateWriteReceipt,
} from "../contracts/note-templates";

export interface TemplateCommandOptions {
  newRequestId?: () => string;
}

/** Fresh UUID request identifier for a new write intent (never reused after ambiguity). */
export function freshTemplateRequestId(): string {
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

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = cloneValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function snapshotTemplateFields(fields: NoteTemplateFields): NoteTemplateFields {
  return Object.freeze({
    name: fields.name,
    description: fields.description,
    title_pattern: fields.title_pattern,
    body: fields.body,
    icon: fields.icon,
    cover: fields.cover,
    properties: Object.freeze(cloneValue(fields.properties ?? {}) as Record<string, unknown>),
    collection_ids: Object.freeze([...(fields.collection_ids ?? [])]) as string[],
  });
}

export function buildCreateTemplateCommand(
  fields: NoteTemplateFields,
  requestId: string,
): Readonly<NoteTemplateCreateBody> {
  return Object.freeze({
    ...snapshotTemplateFields(fields),
    request_id: requestId,
  });
}

export function buildUpdateTemplateCommand(
  id: string,
  expectedRev: number,
  fields: NoteTemplateFields,
  requestId: string,
  removeUnavailable = false,
): Readonly<NoteTemplateUpdateBody> {
  const body: NoteTemplateUpdateBody = {
    ...snapshotTemplateFields(fields),
    request_id: requestId,
    expected_rev: expectedRev,
  };
  if (removeUnavailable) body.remove_unavailable = true;
  return Object.freeze(body);
}

export function buildDeleteTemplateCommand(
  expectedRev: number,
  requestId: string,
): Readonly<NoteTemplateDeleteBody> {
  return Object.freeze({ expected_rev: expectedRev, request_id: requestId });
}

export function buildDuplicateTemplateCommand(
  expectedRev: number,
  requestId: string,
  name: string,
): Readonly<NoteTemplateDuplicateBody> {
  return Object.freeze({ expected_rev: expectedRev, request_id: requestId, name });
}

export function buildApplyTemplateCommand(
  expectedRev: number,
  requestId: string,
  options: { parentId?: string | null; title?: string; timezone?: string } = {},
): Readonly<NoteTemplateApplyBody> {
  const body: NoteTemplateApplyBody = {
    expected_rev: expectedRev,
    request_id: requestId,
  };
  if (options.parentId !== undefined) body.parent_id = options.parentId;
  if (options.title !== undefined) body.title = options.title;
  if (options.timezone !== undefined) body.timezone = options.timezone;
  return Object.freeze(body);
}

export function createNoteTemplateCommands(
  port: NoteTemplatesPort,
  options: TemplateCommandOptions = {},
) {
  const newRequestId = options.newRequestId ?? freshTemplateRequestId;
  return {
    create(fields: NoteTemplateFields, requestId = newRequestId()): Promise<TemplateWriteReceipt> {
      return port.create(buildCreateTemplateCommand(fields, requestId));
    },
    update(
      id: string,
      expectedRev: number,
      fields: NoteTemplateFields,
      options: { requestId?: string; removeUnavailable?: boolean } = {},
    ): Promise<TemplateWriteReceipt> {
      const requestId = options.requestId ?? newRequestId();
      return port.update(
        id,
        buildUpdateTemplateCommand(id, expectedRev, fields, requestId, options.removeUnavailable),
      );
    },
    remove(
      id: string,
      expectedRev: number,
      requestId = newRequestId(),
    ): Promise<TemplateDeleteReceipt> {
      return port.remove(id, buildDeleteTemplateCommand(expectedRev, requestId));
    },
    duplicate(
      id: string,
      expectedRev: number,
      name: string,
      requestId = newRequestId(),
    ): Promise<TemplateWriteReceipt> {
      return port.duplicate(id, buildDuplicateTemplateCommand(expectedRev, requestId, name));
    },
    apply(
      id: string,
      expectedRev: number,
      options: {
        parentId?: string | null;
        title?: string;
        timezone?: string;
        requestId?: string;
      } = {},
    ): Promise<TemplateApplyReceipt> {
      const requestId = options.requestId ?? newRequestId();
      return port.apply(
        id,
        buildApplyTemplateCommand(expectedRev, requestId, {
          parentId: options.parentId,
          title: options.title,
          timezone: options.timezone,
        }),
      );
    },
  };
}
