/** Typed HTTP adapter for /api/covers. Paths are relative to /api. */

import type { WikiClient } from "../../contracts/wiki";
import type {
  CoverGalleryResponse,
  CoverResolveEntryRequest,
  CoverResolveResponse,
  CoverSearchRequest,
  CoverSelectRequest,
  CoverSelectResponse,
  CoversPort,
} from "../../contracts/covers";

export function createCoversClient(api: WikiClient): CoversPort {
  return {
    gallery(options = {}) {
      const params = new URLSearchParams();
      params.set("category", options.category ?? "all");
      params.set("page", String(options.page ?? 1));
      params.set("lang", options.lang ?? "ko");
      if (options.noteId) params.set("note_id", options.noteId);
      return api<CoverGalleryResponse>(`/covers/gallery?${params.toString()}`, {
        signal: options.signal,
      });
    },
    search(body: CoverSearchRequest, signal?: AbortSignal) {
      return api<CoverGalleryResponse>("/covers/search", {
        method: "POST",
        body,
        signal,
      });
    },
    select(body: CoverSelectRequest) {
      return api<CoverSelectResponse>("/covers/select", { method: "POST", body });
    },
    resolve(entries: CoverResolveEntryRequest[], signal?: AbortSignal) {
      return api<CoverResolveResponse>("/covers/resolve", {
        method: "POST",
        body: { entries },
        signal,
      });
    },
  };
}
