/** Collections, embedded saved views, items and query wire contract. */
import type { CollectionField, PropertyOptionColor } from "./properties";

export type CollectionViewKind = "table" | "board" | "gallery" | "list" | "calendar";
export type CollectionViewType = "table" | "board" | "gallery" | "list";

export const COLLECTION_VIEW_TYPES: readonly CollectionViewType[] = [
  "table",
  "board",
  "gallery",
  "list",
];
export const COLLECTION_VIEW_KINDS: readonly CollectionViewKind[] = [
  "table",
  "board",
  "gallery",
  "list",
  "calendar",
];

export type FieldRef =
  | { kind: "property"; id: string }
  | { kind: "builtin"; name: "title" | "created" | "updated" | "position" };

export const BUILTIN_FIELDS = ["title", "created", "updated", "position"] as const;

export type FilterOp =
  | "contains"
  | "equals"
  | "not_equals"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "in"
  | "any"
  | "all"
  | "is_empty"
  | "is_not_empty";

export interface FilterClause {
  field: FieldRef;
  op: FilterOp;
  value: unknown;
}

export interface FilterGroup {
  match: "and" | "or";
  clauses: FilterClause[];
}

export interface SortSpec {
  field: FieldRef;
  direction: "asc" | "desc";
}

export type CollectionSummaryOp = "sum" | "avg" | "populated_count";
export type CollectionSummarySelection = CollectionSummaryOp | "none";

export interface CollectionSummaryPreference {
  property_id: string;
  op: CollectionSummaryOp;
}

export interface CollectionSummaryEntry {
  property_id: string;
  op: CollectionSummaryOp;
  value: string | number | null;
  populated_count: number;
}

export interface CollectionGroupSummaries {
  key: string | boolean | null;
  summaries: CollectionSummaryEntry[];
}

export interface CollectionQuerySummaries {
  filtered: CollectionSummaryEntry[];
  groups: CollectionGroupSummaries[];
}

export interface CollectionView {
  id: string;
  name: string;
  kind: CollectionViewKind;
  visible_properties: string[];
  widths: Record<string, number>;
  filters: FilterClause[];
  filter_match: "and" | "or";
  sorts: SortSpec[];
  group_by: string | null;
  date_property_id: string | null;
  summaries?: CollectionSummaryPreference[];
}

export interface Collection {
  id: string;
  workspace_id: string;
  name: string;
  icon: string;
  description: string;
  properties: CollectionField[];
  views: CollectionView[];
  default_view_id: string | null;
  default_view_kind: CollectionViewKind;
  rev: number;
  content_rev: number;
  created: string;
  updated: string;
  item_count: number;
  document_count: number;
}

export type CollectionTemplate = "blank" | "tasks" | "wiki_hub";

export interface CreateCollectionRequest {
  name: string;
  icon?: string;
  description?: string;
  template?: CollectionTemplate;
  properties?: CollectionField[];
  views?: CollectionView[];
  default_view_id?: string;
  seed_samples?: boolean;
  create_documents?: boolean;
  lang?: "ko" | "en";
}

export interface UpdateCollectionRequest {
  expected_collection_rev: number;
  expected_content_rev?: number;
  expected_properties?: CollectionField[];
  name?: string;
  icon?: string;
  description?: string;
  properties?: CollectionField[];
  option_remaps?: Record<string, Record<string, string | null>>;
  views?: CollectionView[];
  default_view_id?: string | null;
  lang?: "ko" | "en";
}

export interface CollectionItem {
  id: string;
  collection_id: string;
  note_id: string | null;
  title: string;
  icon: string;
  cover: string;
  values: Record<string, unknown>;
  position: number;
  rev: number;
  created: string;
  updated: string;
  note_rev?: number;
  properties_rev?: number;
}

export interface CollectionAck {
  item: CollectionItem;
  collection_rev: number;
  content_rev: number;
}

export interface DeleteItemResponse {
  ok: boolean;
  collection_rev: number;
  content_rev: number;
}

export interface OpenDocumentResponse {
  note_id: string;
  item: CollectionItem;
  collection_rev: number;
  content_rev: number;
}

export interface CollectionQueryRequest {
  view_id?: string | null;
  page?: number;
  limit?: number;
  q?: string;
  filters?: FilterClause[] | FilterGroup;
  filter_match?: "and" | "or";
  sorts?: SortSpec[];
  group_by?: string | null;
  group_key?: string | boolean | null;
  date_property_id?: string | null;
  date_from?: string;
  date_to?: string;
  undated_only?: boolean;
  lang?: "ko" | "en";
  expected_collection_rev?: number;
  expected_content_rev?: number;
  summaries?: CollectionSummaryPreference[];
}

export interface CollectionGroupTotal {
  key: string | boolean | null;
  count: number;
}

export interface CollectionQueryResponse {
  collection: Collection;
  items: CollectionItem[];
  page: number;
  page_size: number;
  item_count: number;
  document_count: number;
  matched_count: number;
  has_more: boolean;
  group_totals: CollectionGroupTotal[];
  summaries?: CollectionQuerySummaries;
  rev: number;
  content_rev: number;
}

export interface CollectionListResponse {
  collections: Collection[];
  has_more: boolean;
  next_offset: number | null;
}

export interface AttachCandidate {
  id: string;
  title: string;
  icon: string;
  already_linked: boolean;
}

export interface AttachCandidatesResponse {
  items: AttachCandidate[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface AttachNotesResponse {
  attached: CollectionItem[];
  already_attached: string[];
  collection_rev: number;
  content_rev: number;
}

export interface CreateItemRequest {
  expected_collection_rev: number;
  title?: string;
  icon?: string;
  cover?: string;
  values?: Record<string, unknown>;
  create_document?: boolean;
  draft_nonce?: string;
}

export interface UpdateItemRequest {
  expected_collection_rev: number;
  expected_item_rev: number;
  expected_content_rev?: number;
  expected_note_rev?: number;
  expected_properties_rev?: number;
  expected_icon?: string;
  expected_cover?: string;
  before_item_id?: string | null;
  title?: string;
  icon?: string;
  cover?: string;
  values?: Record<string, unknown>;
}

export interface DuplicateItemRequest {
  expected_collection_rev: number;
  expected_item_rev: number;
  create_document?: boolean;
  expected_note_rev?: number;
  expected_properties_rev?: number;
}

export const COLLECTION_ERROR_CODES = [
  "collection_changed",
  "content_changed",
  "item_changed",
  "note_changed",
  "properties_changed",
  "definition_changed",
  "property_id_in_use",
  "option_catalog_mismatch",
  "option_limit_exceeded",
  "option_remap_required",
  "type_change_requires_remap",
  "schema_rewrite_too_large",
  "view_dependency",
  "collaboration_required",
  "restricted_source",
] as const;

export type CollectionErrorCode = (typeof COLLECTION_ERROR_CODES)[number];

/** Authoritative server-stale codes distinct from semantic conflicts. */
export const STALE_REVISION_CODES: ReadonlySet<string> = new Set([
  "collection_changed",
  "content_changed",
  "item_changed",
  "note_changed",
  "properties_changed",
  "definition_changed",
]);

/** Typed collection operation port implemented by adapters/web/collections-client.ts. */
export interface CollectionsPort {
  list(options?: {
    limit?: number;
    offset?: number;
    lang?: "ko" | "en";
    signal?: AbortSignal;
  }): Promise<CollectionListResponse>;
  create(body: CreateCollectionRequest): Promise<Collection>;
  get(id: string, lang?: "ko" | "en", signal?: AbortSignal): Promise<Collection>;
  update(id: string, body: UpdateCollectionRequest): Promise<Collection>;
  remove(
    id: string,
    body: { expected_collection_rev: number; expected_content_rev: number },
  ): Promise<{ ok: boolean }>;
  query(
    id: string,
    body: CollectionQueryRequest,
    signal?: AbortSignal,
  ): Promise<CollectionQueryResponse>;
  createItem(id: string, body: CreateItemRequest): Promise<CollectionAck>;
  updateItem(id: string, itemId: string, body: UpdateItemRequest): Promise<CollectionAck>;
  deleteItem(
    id: string,
    itemId: string,
    body: { expected_collection_rev: number; expected_item_rev: number },
  ): Promise<DeleteItemResponse>;
  duplicateItem(id: string, itemId: string, body: DuplicateItemRequest): Promise<CollectionAck>;
  openDocument(
    id: string,
    itemId: string,
    body: { expected_collection_rev: number; expected_item_rev: number },
  ): Promise<OpenDocumentResponse>;
  attachCandidates(
    id: string,
    query: { q?: string; cursor?: string; limit?: number; ids?: string[] },
    signal?: AbortSignal,
  ): Promise<AttachCandidatesResponse>;
  attachNotes(
    id: string,
    body: { expected_collection_rev: number; note_ids: string[] },
  ): Promise<AttachNotesResponse>;
}

export type { PropertyOptionColor };
