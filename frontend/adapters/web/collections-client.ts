/** Typed HTTP adapter for /api/collections. Paths are relative to /api. */

import type {
  AttachCandidatesResponse,
  AttachNotesResponse,
  Collection,
  CollectionAck,
  CollectionListResponse,
  CollectionQueryRequest,
  CollectionQueryResponse,
  CollectionsPort,
  CreateCollectionRequest,
  CreateItemRequest,
  DeleteItemResponse,
  DuplicateItemRequest,
  OpenDocumentResponse,
  UpdateCollectionRequest,
  UpdateItemRequest,
} from "../../contracts/collections";
import type { WikiClient } from "../../contracts/wiki";

export function createCollectionsClient(api: WikiClient): CollectionsPort {
  return {
    list(options = {}) {
      const params = new URLSearchParams();
      params.set("limit", String(options.limit ?? 100));
      params.set("offset", String(options.offset ?? 0));
      if (options.lang) params.set("lang", options.lang);
      return api<CollectionListResponse>(`/collections?${params.toString()}`, {
        signal: options.signal,
      });
    },
    create(body: CreateCollectionRequest) {
      return api<Collection>("/collections", { method: "POST", body });
    },
    async get(id: string, lang?: "ko" | "en", signal?: AbortSignal) {
      const query = lang ? `?lang=${lang}` : "";
      const res = await api<{ collection: Collection }>(
        `/collections/${encodeURIComponent(id)}${query}`,
        { signal },
      );
      return res.collection;
    },
    update(id: string, body: UpdateCollectionRequest) {
      return api<Collection>(`/collections/${encodeURIComponent(id)}`, { method: "PUT", body });
    },
    remove(id: string, body: { expected_collection_rev: number; expected_content_rev: number }) {
      return api<{ ok: boolean }>(`/collections/${encodeURIComponent(id)}`, {
        method: "DELETE",
        body,
      });
    },
    query(id: string, body: CollectionQueryRequest, signal?: AbortSignal) {
      return api<CollectionQueryResponse>(`/collections/${encodeURIComponent(id)}/query`, {
        method: "POST",
        body,
        signal,
      });
    },
    createItem(id: string, body: CreateItemRequest) {
      return api<CollectionAck>(`/collections/${encodeURIComponent(id)}/items`, {
        method: "POST",
        body,
      });
    },
    updateItem(id: string, itemId: string, body: UpdateItemRequest) {
      return api<CollectionAck>(
        `/collections/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`,
        { method: "PUT", body },
      );
    },
    deleteItem(
      id: string,
      itemId: string,
      body: { expected_collection_rev: number; expected_item_rev: number },
    ) {
      return api<DeleteItemResponse>(
        `/collections/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`,
        { method: "DELETE", body },
      );
    },
    duplicateItem(id: string, itemId: string, body: DuplicateItemRequest) {
      return api<CollectionAck>(
        `/collections/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/duplicate`,
        { method: "POST", body },
      );
    },
    openDocument(
      id: string,
      itemId: string,
      body: { expected_collection_rev: number; expected_item_rev: number },
    ) {
      return api<OpenDocumentResponse>(
        `/collections/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/open-document`,
        { method: "POST", body },
      );
    },
    attachCandidates(
      id: string,
      query: { q?: string; cursor?: string; limit?: number; ids?: string[] },
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams();
      if (query.ids) {
        params.set("ids", query.ids.map((value) => encodeURIComponent(value)).join(","));
      } else {
        params.set("q", query.q ?? "");
        params.set("limit", String(query.limit ?? 50));
        if (query.cursor) params.set("cursor", query.cursor);
      }
      return api<AttachCandidatesResponse>(
        `/collections/${encodeURIComponent(id)}/attach-candidates?${params.toString()}`,
        { signal },
      );
    },
    attachNotes(id: string, body: { expected_collection_rev: number; note_ids: string[] }) {
      return api<AttachNotesResponse>(`/collections/${encodeURIComponent(id)}/attach-notes`, {
        method: "POST",
        body,
      });
    },
  };
}
