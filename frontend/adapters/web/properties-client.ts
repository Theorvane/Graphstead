/** Typed HTTP adapter for /api/properties and /api/notes/{id}/properties. */

import type {
  CreatePropertyRequest,
  NotePropertiesResponse,
  NotePropertiesUpdate,
  PropertiesPort,
  PropertyDefinition,
  UpdatePropertyRequest,
} from "../../contracts/properties";
import type { WikiClient } from "../../contracts/wiki";

export function createPropertiesClient(api: WikiClient): PropertiesPort {
  return {
    list() {
      return api<PropertyDefinition[]>("/properties");
    },
    create(body: CreatePropertyRequest) {
      return api<PropertyDefinition>("/properties", { method: "POST", body });
    },
    update(id: string, body: UpdatePropertyRequest) {
      return api<PropertyDefinition>(`/properties/${encodeURIComponent(id)}`, {
        method: "PUT",
        body,
      });
    },
    getNote(noteId: string, signal?: AbortSignal) {
      return api<NotePropertiesResponse>(`/notes/${encodeURIComponent(noteId)}/properties`, {
        signal,
      });
    },
    updateNote(
      noteId: string,
      body: { expected_rev: number; properties: Record<string, unknown> },
    ) {
      return api<NotePropertiesUpdate>(`/notes/${encodeURIComponent(noteId)}/properties`, {
        method: "PUT",
        body,
      });
    },
  };
}
