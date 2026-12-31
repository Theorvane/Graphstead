/** Workspace note templates wire contract and typed port. */

export type TemplateIssue = "properties_invalid" | "collections_unavailable";

export type TemplateErrorCode =
  | "template_invalid"
  | "template_pattern_invalid"
  | "template_timezone_invalid"
  | "template_photo_unsupported"
  | "template_property_invalid"
  | "template_too_large"
  | "template_title_invalid"
  | "template_forbidden"
  | "template_not_found"
  | "template_parent_unavailable"
  | "template_collection_unavailable"
  | "template_changed"
  | "template_dependencies_changed"
  | "template_limit"
  | "template_request_reused"
  | "template_rate_limited"
  | "template_unavailable";

export const TEMPLATE_ERROR_CODES: readonly TemplateErrorCode[] = [
  "template_invalid",
  "template_pattern_invalid",
  "template_timezone_invalid",
  "template_photo_unsupported",
  "template_property_invalid",
  "template_too_large",
  "template_title_invalid",
  "template_forbidden",
  "template_not_found",
  "template_parent_unavailable",
  "template_collection_unavailable",
  "template_changed",
  "template_dependencies_changed",
  "template_limit",
  "template_request_reused",
  "template_rate_limited",
  "template_unavailable",
];

export const TEMPLATE_FIELD_KEYS = [
  "name",
  "description",
  "title_pattern",
  "body",
  "icon",
  "cover",
  "properties",
  "collection_ids",
] as const;

export interface NoteTemplateFields {
  name: string;
  description: string;
  title_pattern: string;
  body: string;
  icon: string;
  cover: string;
  properties: Record<string, unknown>;
  collection_ids: string[];
}

export interface NoteTemplateSummary {
  id: string;
  rev: number;
  name: string;
  description: string;
  icon: string;
  updated: string;
}

export interface NoteTemplateDetail extends NoteTemplateFields {
  id: string;
  rev: number;
  created: string;
  updated: string;
  issues: TemplateIssue[];
}

export interface NoteTemplateListResponse {
  templates: NoteTemplateSummary[];
  can_manage: boolean;
  can_create_root: boolean;
}

export interface NoteTemplateDetailResponse {
  template: NoteTemplateDetail;
}

export interface TemplateWriteReceipt {
  id: string;
  rev: number;
}

export interface TemplateDeleteReceipt {
  id: string;
  deleted: true;
}

export interface TemplateApplyReceipt {
  note_id: string;
  rev: number;
}

export interface NoteTemplateCreateBody extends NoteTemplateFields {
  request_id: string;
}

export interface NoteTemplateUpdateBody extends NoteTemplateFields {
  request_id: string;
  expected_rev: number;
  remove_unavailable?: boolean;
}

export interface NoteTemplateDeleteBody {
  expected_rev: number;
  request_id: string;
}

export interface NoteTemplateDuplicateBody {
  expected_rev: number;
  request_id: string;
  name: string;
}

export interface NoteTemplateApplyBody {
  expected_rev: number;
  request_id: string;
  parent_id?: string | null;
  title?: string;
  timezone?: string;
}

export interface NoteTemplatesPort {
  list(signal?: AbortSignal): Promise<NoteTemplateListResponse>;
  get(id: string, signal?: AbortSignal): Promise<NoteTemplateDetail>;
  create(body: NoteTemplateCreateBody, signal?: AbortSignal): Promise<TemplateWriteReceipt>;
  update(
    id: string,
    body: NoteTemplateUpdateBody,
    signal?: AbortSignal,
  ): Promise<TemplateWriteReceipt>;
  remove(
    id: string,
    body: NoteTemplateDeleteBody,
    signal?: AbortSignal,
  ): Promise<TemplateDeleteReceipt>;
  duplicate(
    id: string,
    body: NoteTemplateDuplicateBody,
    signal?: AbortSignal,
  ): Promise<TemplateWriteReceipt>;
  apply(
    id: string,
    body: NoteTemplateApplyBody,
    signal?: AbortSignal,
  ): Promise<TemplateApplyReceipt>;
}
