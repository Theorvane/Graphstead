/** Typed HTTP adapter for /api/note-templates. Paths are relative to /api. */

import type {
  NoteTemplateApplyBody,
  NoteTemplateCreateBody,
  NoteTemplateDeleteBody,
  NoteTemplateDetail,
  NoteTemplateDetailResponse,
  NoteTemplateDuplicateBody,
  NoteTemplateListResponse,
  NoteTemplatesPort,
  NoteTemplateUpdateBody,
  TemplateApplyReceipt,
  TemplateDeleteReceipt,
  TemplateWriteReceipt,
} from "../../contracts/note-templates";
import type { WikiClient } from "../../contracts/wiki";

export function createNoteTemplatesClient(api: WikiClient): NoteTemplatesPort {
  const base = (id: string) => `/note-templates/${encodeURIComponent(id)}`;
  return {
    list(signal?: AbortSignal) {
      return api<NoteTemplateListResponse>("/note-templates", { signal });
    },
    async get(id: string, signal?: AbortSignal) {
      const res = await api<NoteTemplateDetailResponse>(base(id), { signal });
      return res.template as NoteTemplateDetail;
    },
    create(body: NoteTemplateCreateBody, signal?: AbortSignal) {
      return api<TemplateWriteReceipt>("/note-templates", { method: "POST", body, signal });
    },
    update(id: string, body: NoteTemplateUpdateBody, signal?: AbortSignal) {
      return api<TemplateWriteReceipt>(base(id), { method: "PUT", body, signal });
    },
    remove(id: string, body: NoteTemplateDeleteBody, signal?: AbortSignal) {
      return api<TemplateDeleteReceipt>(base(id), { method: "DELETE", body, signal });
    },
    duplicate(id: string, body: NoteTemplateDuplicateBody, signal?: AbortSignal) {
      return api<TemplateWriteReceipt>(`${base(id)}/duplicate`, {
        method: "POST",
        body,
        signal,
      });
    },
    apply(id: string, body: NoteTemplateApplyBody, signal?: AbortSignal) {
      return api<TemplateApplyReceipt>(`${base(id)}/apply`, {
        method: "POST",
        body,
        signal,
      });
    },
  };
}
