/** Shared wire data. IDs are opaque; Markdown is an unnormalized UTF-8 string. */
import type { PublicCoverCredit } from "./covers";
export interface NoteSummary {
  id: string;
  workspace_id?: string;
  title: string;
  rev: number;
  indexed: number;
  updated: string;
  notebook?: string;
  parent_id?: string | null;
  icon?: string;
  cover?: string;
  cover_credit?: PublicCoverCredit | null;
}
export interface Note extends NoteSummary {
  body: string;
  deleted?: boolean;
}
export interface EditorDocument {
  notebook?: string;
  workspace_id?: string;
  id: string | null;
  parent_id?: string | null;
  icon?: string;
  cover?: string;
  title: string;
  rev: number;
  indexed: number;
  body?: string;
  updated?: string;
}
export interface SaveNote {
  title: string;
  body: string;
  rev?: number;
}
export interface Policy {
  enabled: boolean;
  rev: number;
}
export interface SourcePolicy extends Policy {
  source_id: string;
}
export interface JevPolicy extends Policy {
  configured: boolean;
  sources: SourcePolicy[];
}
export interface Status {
  total: number;
  indexed: number;
  jobs: {
    note_id: string;
    wanted: number;
    attempts: number;
    error: string | null;
    next_try: string;
  }[];
  embedding: string;
  revision: string;
}
export interface Graph {
  nodes: { id: string; title: string }[];
  edges: {
    source: string;
    target: string;
    kind: "wikilink" | "automatic" | "manual_related";
    provenance?: Record<string, unknown>;
  }[];
}
export interface Citation {
  id: string;
  title: string;
  score: number;
  snippet: string;
  passage: string;
  revision: number;
  anchor: string;
  heading: string;
  start_line: number;
  end_line: number;
  citation_id: string;
  content_hash: string;
  model_version: string;
  retrieval: string[];
  url: string;
}
export interface SearchFilters {
  updated_after?: string;
  updated_before?: string;
  source?: string;
  parent_id?: string;
  collection_id?: string;
}
export type SavedSearchMode = "keyword" | "hybrid" | "semantic";
export const SAVED_SEARCH_MODES: readonly SavedSearchMode[] = ["keyword", "hybrid", "semantic"];
export const SEARCH_FILTER_KEYS = [
  "updated_after",
  "updated_before",
  "source",
  "parent_id",
  "collection_id",
] as const;
export interface SavedSearch {
  id: string;
  name: string;
  query_text: string;
  mode: SavedSearchMode;
  filters: SearchFilters;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface SavedSearchCreate {
  name: string;
  query_text: string;
  mode: SavedSearchMode;
  filters: SearchFilters;
}
export interface SavedSearchUpdate {
  expected_version: number;
  name?: string;
  query_text?: string;
  mode?: SavedSearchMode;
  filters?: SearchFilters;
}
export interface SavedSearchDelete {
  id: string;
  deleted: true;
}
const savedSearchFilterKeys: ReadonlySet<string> = new Set(SEARCH_FILTER_KEYS);
export function unicodeLength(value: string) {
  return Array.from(value).length;
}
export function isSavedSearchFilters(value: unknown): value is SearchFilters {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([key, item]) =>
      savedSearchFilterKeys.has(key) &&
      typeof item === "string" &&
      item.trim().length > 0 &&
      unicodeLength(item) <= 200,
  );
}
export function isSavedSearch(value: unknown): value is SavedSearch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    unicodeLength(item.id) <= 64 &&
    typeof item.name === "string" &&
    item.name.trim().length > 0 &&
    unicodeLength(item.name) <= 100 &&
    typeof item.query_text === "string" &&
    item.query_text.trim().length > 0 &&
    unicodeLength(item.query_text) <= 500 &&
    typeof item.mode === "string" &&
    (SAVED_SEARCH_MODES as readonly string[]).includes(item.mode) &&
    isSavedSearchFilters(item.filters) &&
    Number.isSafeInteger(item.version) &&
    (item.version as number) >= 1 &&
    typeof item.created_at === "string" &&
    item.created_at.length > 0 &&
    typeof item.updated_at === "string" &&
    item.updated_at.length > 0
  );
}
export function isSavedSearchList(value: unknown): value is SavedSearch[] {
  return Array.isArray(value) && value.every(isSavedSearch);
}
export function isSavedSearchDelete(value: unknown, id: string): value is SavedSearchDelete {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.id === id && item.deleted === true;
}
export interface ManualAnnotations {
  rev: number;
  tags: string[];
  categories: string[];
  related: string[];
  suppressions: Record<string, string[]>;
}
export interface Annotations {
  manual: ManualAnnotations;
  derived: null | {
    tags: string[];
    categories: string[];
    provider: string;
    applied: string;
    source_rev: number;
    rule_version: string;
  };
  related: { target: string; provider: string }[];
}
export interface Backlink {
  id: string;
  title: string;
  revision: number;
  context?: string;
  anchor?: string;
  kind: string;
}
export interface ClientOptions {
  signal?: AbortSignal;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  onAgentProgress?: (event: AgentRunProgress) => void;
}
export interface UserProfile {
  id: string;
  username: string;
  display_name: string;
  is_admin: boolean;
}
export interface SessionInfo {
  csrf: string;
  user?: UserProfile;
  workspace_id?: string;
  role?: "owner" | "editor" | "viewer" | null;
}
export interface WorkspaceSummary {
  id: string;
  name: string;
  role: "owner" | "editor" | "viewer";
}
export interface WorkspaceMember {
  id: string;
  username: string;
  display_name: string;
  disabled: boolean;
  role: "owner" | "editor" | "viewer";
}
export type WorkspaceRole = WorkspaceMember["role"];
export interface WorkspaceGroup {
  id: string;
  name: string;
  user_ids: string[];
}
export interface CreatedWorkspaceUser {
  id: string;
  username: string;
  display_name: string;
  role: WorkspaceRole;
}
/** Owner-only trash entry; never includes storage keys. Null actor/date = legacy delete. */
export interface TrashItem {
  id: string;
  title: string;
  rev: number;
  icon: string;
  restricted: boolean;
  parent_id: string | null;
  parent_title: string | null;
  parent_deleted: boolean;
  deleted_at: string | null;
  deleted_by_name: string | null;
  collaborative: boolean;
}
export interface TrashPage {
  items: TrashItem[];
  has_more: boolean;
}
export interface TrashRestoreResult {
  id: string;
  rev: number;
  parent_id: string | null;
  restricted: boolean;
  moved_to_root: boolean;
}
export interface VersionRow {
  rev: number;
  title: string;
  deleted: boolean;
  created_at: string | null;
  actor_name: string | null;
}
export interface VersionPage {
  id: string;
  current_rev: number;
  collaborative: boolean;
  items: VersionRow[];
  next_before_rev: number | null;
}
export interface VersionDetail extends VersionRow {
  id: string;
  current_rev: number;
  body: string;
}
export interface VersionRestoreRequest {
  expected_rev: number;
  confirm_current_access: true;
}
export interface VersionRestoreResult {
  id: string;
  rev: number;
  restored_from: number;
}
export type SectionId = "favorites" | "recent" | "shared" | "collections" | "pages";
export interface NavigationPreferences {
  rev: number;
  updated_at: string | null;
  pinned_note_ids: string[];
  recent_note_ids: string[];
  recent_enabled: boolean;
  section_order: SectionId[];
  section_collapsed: SectionId[];
  section_hidden: SectionId[];
  landing_note_id: string | null;
}
export interface NavigationPatch {
  expected_rev: number;
  pinned_note_ids?: string[];
  recent_enabled?: boolean;
  section_order?: SectionId[];
  section_collapsed?: SectionId[];
  section_hidden?: SectionId[];
  landing_note_id?: string | null;
  visit_note_id?: string;
  clear_recent?: true;
}
export interface NoteShare {
  id: string;
  username: string;
  display_name: string;
  role: "viewer" | "editor";
  created?: string;
}
export interface SharedNoteSummary extends NoteSummary {
  workspace_id: string;
  workspace_name: string;
  share_role: "viewer" | "editor";
}
export interface NotePermissions {
  id: string;
  read: boolean;
  write: boolean;
  admin: boolean;
  parent_id?: string | null;
  restricted?: boolean;
  grants?: { subject_kind: "user" | "group"; subject_id: string }[];
}
export interface ShareLink {
  id: string;
  token: string;
  scope_type: "note" | "workspace";
  workspace_id: string;
  note_id: string | null;
  access_mode: "public_read" | "invite";
  role: "viewer" | "editor";
  expires: string | null;
  created: string;
  url: string;
}
export interface PublicShareNote {
  id: string;
  title: string;
  icon?: string;
  cover?: string;
  cover_credit?: PublicCoverCredit | null;
  rev: number;
  updated: string;
  html: string;
}
export type PublicShareResponse =
  | {
      kind: "invite";
      scope_type: "note" | "workspace";
      role: "viewer" | "editor";
      workspace_name: string;
      note_title: string | null;
      note_icon: string;
      expires: string | null;
    }
  | {
      kind: "public_read";
      scope_type: "note";
      workspace_name: string;
      note: PublicShareNote;
    }
  | {
      kind: "public_read";
      scope_type: "workspace";
      workspace_name: string;
      notes: NoteSummary[];
      active_note: PublicShareNote | null;
    };
export interface AcceptShareResponse {
  ok: boolean;
  scope_type: "note" | "workspace";
  workspace_id: string;
  note_id: string | null;
  role: "owner" | "editor" | "viewer";
}
export interface PluginCommandDef {
  id: string;
  label: string;
  action: "insert_snippet" | "create_note" | "copy_rag_prompt";
  content: string;
  title?: string;
}
export interface CustomPluginManifest {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  icon: string;
  category: string;
  commands: PluginCommandDef[];
  themeVars: Record<string, string>;
}
export interface MarketplacePlugin {
  id: string;
  version: string;
  author: string;
  category: string;
  icon: string;
  verified: boolean;
  default_enabled?: boolean;
  name: { ko: string; en: string };
  description: { ko: string; en: string };
  capabilities: string[];
  default_settings: Record<string, unknown>;
  installed: boolean;
  enabled: boolean;
  settings: Record<string, unknown>;
}
export interface InstalledPlugin {
  id: string;
  enabled: boolean;
  version: string;
  source: "marketplace" | "custom";
  settings: Record<string, unknown>;
  manifest: CustomPluginManifest | null;
  catalog: Omit<MarketplacePlugin, "installed" | "enabled" | "settings"> | null;
  installed_at?: string;
}
export interface MarketplaceResponse {
  catalog: MarketplacePlugin[];
  custom: InstalledPlugin[];
}
export type AgentStepKind =
  | "search"
  | "read"
  | "list"
  | "tree"
  | "graph"
  | "collection"
  | "tasks"
  | "propose"
  | "reasoning"
  | "synth"
  | "fallback"
  | "error";
export interface AgentStep {
  tool: string;
  label: string;
  status: "done" | "running" | "error";
  detail: string;
  kind?: AgentStepKind;
  target?: string;
  duration_ms?: number;
  summary?: string;
  partial?: boolean;
}
export type AgentRunStage =
  "preparing" | "choosing" | "continuing" | "searching" | "generating" | "saving" | "recovering";
export interface AgentLiveStart {
  tool: string;
  label: string;
  kind: AgentStepKind;
  status: "running";
  detail: "";
}
export interface AgentLiveEnd {
  tool: string;
  label: string;
  kind: AgentStepKind;
  status: "done" | "error";
  detail: string;
  duration_ms: number;
  target?: string;
  partial?: true;
}
export type AgentRunProgress =
  | { type: "status"; stage: AgentRunStage }
  | { type: "step_start"; id: number; step: AgentLiveStart }
  | { type: "step_end"; id: number; step: AgentLiveEnd };
export type AgentRunEvent =
  | AgentRunProgress
  | { type: "heartbeat" }
  | { type: "done"; result: AgentRunResponse }
  | { type: "error"; status: number; detail: string };
export interface AgentCitation {
  id: string;
  title: string;
  heading: string;
  anchor: string;
  snippet: string;
  revision: number;
}
export interface AgentSuggestedLink {
  id: string;
  title: string;
  reason: string;
}
export interface AgentTaskItem {
  note_id: string;
  note_title: string;
  text: string;
  done: boolean;
}
export type AgentActionType =
  | "ask"
  | "summarize"
  | "suggest_links"
  | "extract_tasks"
  | "draft"
  | "continue"
  | "improve"
  | "translate"
  | "shorten"
  | "expand";
export type ChatScope = "note" | "workspace" | "graph" | "chat";
export interface ChatSessionMeta {
  id: string;
  title: string;
  scope: ChatScope;
  created_at: string;
  updated_at: string;
  msg_count: number;
  rev: number;
}
export interface ProposalRef {
  proposal_id: string;
  turn_id: string;
  status: ProposalStatus;
  expires_at: string;
}
export type ProposalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";
export type ProposalKind =
  | "create_page"
  | "update_page"
  | "move_page"
  | "trash_page"
  | "create_collection"
  | "add_collection_property"
  | "create_collection_item"
  | "update_collection_item"
  | "delete_collection_item"
  | "create_note_template"
  | "update_note_template"
  | "delete_note_template"
  | "create_page_from_template";
export interface ProposalAppliedTarget {
  kind: ProposalKind;
  target_id: string;
  collection: { id: string; name: string } | null;
}
export interface ProposalCollectionRef {
  id: string;
  name: string;
  rev?: number;
  content_rev?: number;
}
export interface ProposalPreview {
  kind: ProposalKind;
  workspace: { id: string; name: string };
  target_id: string;
  collection: { id: string; name: string } | null;
  collections?: ProposalCollectionRef[] | null;
  template?: Record<string, unknown> | null;
  from_path: { id: string; title: string; rev: number }[] | null;
  to_path: { id: string; title: string; rev: number }[] | null;
  expected_rev: number | null;
  mode: "append" | "replace" | "patch" | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  warnings: string[];
}
export interface ProposalDetail extends ProposalRef {
  preview?: ProposalPreview;
  review_token?: string;
}
export interface ChatSessionMessage {
  id: string;
  turn_id?: string;
  role: "user" | "assistant";
  content: string;
  scope: ChatScope;
  created_at: string;
  truncated?: boolean;
  unavailable?: boolean;
  proposal?: ProposalRef;
  response?: {
    action: AgentActionType;
    mode: "local_rag" | "llm_rag";
    source_truncated: boolean;
    citations: AgentCitation[];
    steps: AgentStep[];
  } | null;
}
export interface ChatSessionListResponse {
  sessions: ChatSessionMeta[];
}
export interface ChatSessionDetailResponse {
  session: ChatSessionMeta;
  messages: ChatSessionMessage[];
  pending_turn?: {
    turn_id: string;
    expected_session_rev: number;
    status: "pending_projection" | "legacy";
  } | null;
}
export interface AgentRecoverResponse {
  session: ChatSessionMeta;
}
export interface AgentDiscardPendingResponse {
  outcome: "discarded" | "projected" | "already_applied" | "no_commit";
  session: ChatSessionMeta;
}
export interface AgentRunResponse {
  replace_allowed: boolean;
  source_truncated: boolean;
  mode: "local_rag" | "llm_rag";
  action: AgentActionType;
  steps: AgentStep[];
  answer: string;
  insertable_markdown: string;
  suggested_title: string;
  citations: AgentCitation[];
  suggested_links: AgentSuggestedLink[];
  tasks: AgentTaskItem[];
  session?: ChatSessionMeta;
  turn_id?: string;
  proposal?: ProposalRef;
}
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export interface AgentModelItem {
  id: string;
  label: string;
  default_effort: ReasoningEffort | null;
  efforts: ReasoningEffort[];
}
export type AgentProviderKind = "openai" | "gemini" | "ollama" | "lmstudio" | "codex" | "custom";
export interface AgentProvider {
  provider_id: string;
  provider_rev: string;
  kind: AgentProviderKind;
  name: string;
  base_url: string;
  has_api_key: boolean;
}
export interface AgentSettings {
  enabled: boolean;
  provider_id: string | null;
  config_id: string | null;
  base_url: string;
  has_api_key: boolean;
  model: string;
  reasoning_effort: ReasoningEffort | null;
  providers: AgentProvider[];
}
export interface AgentSelectionUpdate {
  expected_config_id: string;
  provider_id: string;
  expected_provider_rev: string;
  model: string;
  reasoning_effort: ReasoningEffort | null;
}
export interface AgentModelList {
  config_id: string | null;
  groups: {
    provider_id: string;
    provider_rev: string;
    name: string;
    items: AgentModelItem[];
    error: string | null;
  }[];
}
/** Per-request model choice; explicit engine keeps UI and server in sync. */
export type HeadingAnchorState = "live" | "deleted" | "ambiguous";
export type HeadingAnchorRetiredState = "deleted" | "ambiguous";
export type SectionLinkLabelMode = "live" | "static";
export interface HeadingAnchorInfo {
  anchor_id: string;
  title: string;
  level: number;
  start: number;
  end: number;
  section_end: number;
  parent_anchor_id: string | null;
  state: "live";
}
export interface HeadingAnchorList {
  note_id: string;
  rev: number;
  parser_version: string;
  headings: HeadingAnchorInfo[];
}
export interface HeadingAnchorLive extends HeadingAnchorInfo {
  note_id: string;
  rev: number;
}
export interface HeadingAnchorRetired {
  note_id: string;
  anchor_id: string;
  state: HeadingAnchorRetiredState;
  retired_rev: number | null;
}
export type HeadingAnchorResolution = HeadingAnchorLive | HeadingAnchorRetired;
export interface HeadingPending {
  status: "pending";
  detail: string;
  note_id: string;
  rev?: number;
}
export type HeadingListResult = HeadingAnchorList | HeadingPending;
export type HeadingAnchorResult = HeadingAnchorResolution | HeadingPending;
export interface SectionLink {
  id: string;
  source_note_id: string;
  target_note_id: string;
  target_anchor_id: string;
  label_mode: SectionLinkLabelMode;
  caption: string | null;
  version: number;
}
export interface SectionLinkDelete {
  id: string;
  deleted: true;
}
interface SectionLinkCreateBase {
  expected_source_rev: number;
  target_note_id: string;
  target_anchor_id: string;
  expected_target_rev: number;
}
export type SectionLinkCreateRequest =
  | (SectionLinkCreateBase & { label_mode: "live" })
  | (SectionLinkCreateBase & { label_mode: "static"; caption: string });
interface SectionLinkUpdateBase extends SectionLinkCreateBase {
  expected_old_target_rev: number;
  expected_link_version: number;
}
export type SectionLinkUpdateRequest =
  | (SectionLinkUpdateBase & { label_mode: "live" })
  | (SectionLinkUpdateBase & { label_mode: "static"; caption: string });
export interface SectionLinkDeleteRequest {
  expected_source_rev: number;
  expected_old_target_rev: number;
  expected_link_version: number;
}
export interface SectionBacklinkGroup {
  anchor_id: string;
  state: HeadingAnchorState;
  title: string | null;
  level: number | null;
  start: number | null;
  end: number | null;
  section_end: number | null;
  parent_anchor_id: string | null;
  retired_rev: number | null;
  source_count: number;
}
export interface SectionBacklinkAnchorMeta {
  anchor_id: string;
  state: HeadingAnchorState;
  title: string | null;
  level: number | null;
  start: number | null;
  end: number | null;
  section_end: number | null;
  parent_anchor_id: string | null;
  retired_rev: number | null;
}
export interface SectionBacklinksSummary {
  note_id: string;
  rev: number;
  parser_version: string;
  groups: SectionBacklinkGroup[];
}
export interface SectionBacklinkEntry {
  link_id: string;
  source_note_id: string;
  source_title: string;
  target_anchor_id: string;
  label_mode: SectionLinkLabelMode;
  caption: string | null;
  link_version: number;
}
export interface SectionBacklinkGroupPage {
  note_id: string;
  rev: number;
  parser_version: string;
  anchor: SectionBacklinkAnchorMeta;
  source_count: number;
  entries: SectionBacklinkEntry[];
  next_cursor: string | null;
  has_more: boolean;
}
export type SectionBacklinksResult =
  SectionBacklinksSummary | SectionBacklinkGroupPage | HeadingPending;
const SECTION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isSectionRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
export function isCanonicalSectionUuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && SECTION_UUID_PATTERN.test(value);
}
function isSectionString(value: unknown, max = 512): value is string {
  return typeof value === "string" && value.length <= max;
}
function isSectionPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function isSectionNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isExactSectionKeys(item: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(item);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(item, key))
  );
}
function isSectionPending(value: unknown): value is HeadingPending {
  if (!isSectionRecord(value)) return false;
  const keys =
    value.rev === undefined
      ? ["status", "detail", "note_id"]
      : ["status", "detail", "note_id", "rev"];
  return (
    isExactSectionKeys(value, keys) &&
    value.status === "pending" &&
    isSectionString(value.detail, 200) &&
    (value.detail as string).length > 0 &&
    isCanonicalSectionUuid(value.note_id) &&
    (value.rev === undefined || isSectionPositiveInt(value.rev))
  );
}
export function isHeadingPending(value: unknown): value is HeadingPending {
  return isSectionPending(value);
}
export function isSectionBacklinksPending(value: unknown): value is HeadingPending {
  return isSectionPending(value);
}
function isSectionLabelMode(value: unknown): value is SectionLinkLabelMode {
  return value === "live" || value === "static";
}
function isSectionCaptionPair(mode: unknown, caption: unknown, hasCaption: boolean): boolean {
  if (!isSectionLabelMode(mode)) return false;
  if (mode === "live") return hasCaption ? caption === null : true;
  return (
    typeof caption === "string" &&
    caption.length > 0 &&
    caption.length <= 500 &&
    !caption.includes("\x00")
  );
}
function isHeadingAnchorInfo(value: unknown): value is HeadingAnchorInfo {
  if (!isSectionRecord(value)) return false;
  if (
    !isExactSectionKeys(value, [
      "anchor_id",
      "title",
      "level",
      "start",
      "end",
      "section_end",
      "parent_anchor_id",
      "state",
    ])
  )
    return false;
  const level = value.level;
  const start = value.start,
    end = value.end,
    sectionEnd = value.section_end;
  return (
    isCanonicalSectionUuid(value.anchor_id) &&
    typeof value.title === "string" &&
    typeof level === "number" &&
    Number.isSafeInteger(level) &&
    level >= 1 &&
    level <= 6 &&
    isSectionNonNegativeInt(start) &&
    isSectionNonNegativeInt(end) &&
    isSectionNonNegativeInt(sectionEnd) &&
    start <= end &&
    end <= sectionEnd &&
    (value.parent_anchor_id === null || isCanonicalSectionUuid(value.parent_anchor_id)) &&
    value.state === "live"
  );
}
export function isHeadingAnchorList(value: unknown): value is HeadingAnchorList {
  if (!isSectionRecord(value)) return false;
  if (!isExactSectionKeys(value, ["note_id", "rev", "parser_version", "headings"])) return false;
  return (
    isCanonicalSectionUuid(value.note_id) &&
    isSectionPositiveInt(value.rev) &&
    isSectionString(value.parser_version, 64) &&
    (value.parser_version as string).length > 0 &&
    Array.isArray(value.headings) &&
    value.headings.every(isHeadingAnchorInfo)
  );
}
export function isHeadingAnchorLive(value: unknown): value is HeadingAnchorLive {
  if (!isSectionRecord(value)) return false;
  if (
    !isExactSectionKeys(value, [
      "note_id",
      "rev",
      "anchor_id",
      "title",
      "level",
      "start",
      "end",
      "section_end",
      "parent_anchor_id",
      "state",
    ])
  )
    return false;
  const info = { ...value };
  delete info.note_id;
  delete info.rev;
  return (
    isCanonicalSectionUuid(value.note_id) &&
    isSectionPositiveInt(value.rev) &&
    isHeadingAnchorInfo(info)
  );
}
export function isHeadingAnchorRetired(value: unknown): value is HeadingAnchorRetired {
  if (!isSectionRecord(value)) return false;
  if (!isExactSectionKeys(value, ["note_id", "anchor_id", "state", "retired_rev"])) return false;
  return (
    isCanonicalSectionUuid(value.note_id) &&
    isCanonicalSectionUuid(value.anchor_id) &&
    (value.state === "deleted" || value.state === "ambiguous") &&
    (value.retired_rev === null || isSectionPositiveInt(value.retired_rev))
  );
}
export function isHeadingAnchorResolution(value: unknown): value is HeadingAnchorResolution {
  return isHeadingAnchorLive(value) || isHeadingAnchorRetired(value);
}
export function isSectionLink(value: unknown): value is SectionLink {
  if (!isSectionRecord(value)) return false;
  if (
    !isExactSectionKeys(value, [
      "id",
      "source_note_id",
      "target_note_id",
      "target_anchor_id",
      "label_mode",
      "caption",
      "version",
    ])
  )
    return false;
  return (
    isCanonicalSectionUuid(value.id) &&
    isCanonicalSectionUuid(value.source_note_id) &&
    isCanonicalSectionUuid(value.target_note_id) &&
    isCanonicalSectionUuid(value.target_anchor_id) &&
    isSectionLabelMode(value.label_mode) &&
    isSectionCaptionPair(value.label_mode, value.caption, true) &&
    isSectionPositiveInt(value.version)
  );
}
export function isSectionLinkDelete(value: unknown, id?: string): value is SectionLinkDelete {
  if (!isSectionRecord(value)) return false;
  if (!isExactSectionKeys(value, ["id", "deleted"])) return false;
  return (
    isCanonicalSectionUuid(value.id) &&
    (id === undefined || value.id === id) &&
    value.deleted === true
  );
}
function isSectionAnchorMeta(value: unknown, withCount: boolean): boolean {
  if (!isSectionRecord(value)) return false;
  const keys = withCount
    ? [
        "anchor_id",
        "state",
        "title",
        "level",
        "start",
        "end",
        "section_end",
        "parent_anchor_id",
        "retired_rev",
        "source_count",
      ]
    : [
        "anchor_id",
        "state",
        "title",
        "level",
        "start",
        "end",
        "section_end",
        "parent_anchor_id",
        "retired_rev",
      ];
  if (!isExactSectionKeys(value, keys)) return false;
  if (!isCanonicalSectionUuid(value.anchor_id)) return false;
  if (withCount && !isSectionPositiveInt(value.source_count)) return false;
  if (value.state === "live") {
    return (
      typeof value.title === "string" &&
      typeof value.level === "number" &&
      Number.isSafeInteger(value.level) &&
      value.level >= 1 &&
      value.level <= 6 &&
      isSectionNonNegativeInt(value.start) &&
      isSectionNonNegativeInt(value.end) &&
      isSectionNonNegativeInt(value.section_end) &&
      value.start <= value.end &&
      value.end <= value.section_end &&
      (value.parent_anchor_id === null || isCanonicalSectionUuid(value.parent_anchor_id)) &&
      value.retired_rev === null
    );
  }
  if (value.state !== "deleted" && value.state !== "ambiguous") return false;
  return (
    value.title === null &&
    value.level === null &&
    value.start === null &&
    value.end === null &&
    value.section_end === null &&
    value.parent_anchor_id === null &&
    (value.retired_rev === null || isSectionPositiveInt(value.retired_rev))
  );
}
export function isSectionBacklinkGroup(value: unknown): value is SectionBacklinkGroup {
  return isSectionAnchorMeta(value, true);
}
export function isSectionBacklinksSummary(value: unknown): value is SectionBacklinksSummary {
  if (!isSectionRecord(value)) return false;
  if (!isExactSectionKeys(value, ["note_id", "rev", "parser_version", "groups"])) return false;
  return (
    isCanonicalSectionUuid(value.note_id) &&
    isSectionPositiveInt(value.rev) &&
    isSectionString(value.parser_version, 64) &&
    (value.parser_version as string).length > 0 &&
    Array.isArray(value.groups) &&
    value.groups.every(isSectionBacklinkGroup)
  );
}
export function isSectionBacklinkEntry(value: unknown): value is SectionBacklinkEntry {
  if (!isSectionRecord(value)) return false;
  if (
    !isExactSectionKeys(value, [
      "link_id",
      "source_note_id",
      "source_title",
      "target_anchor_id",
      "label_mode",
      "caption",
      "link_version",
    ])
  )
    return false;
  return (
    isCanonicalSectionUuid(value.link_id) &&
    isCanonicalSectionUuid(value.source_note_id) &&
    typeof value.source_title === "string" &&
    isCanonicalSectionUuid(value.target_anchor_id) &&
    isSectionLabelMode(value.label_mode) &&
    isSectionCaptionPair(value.label_mode, value.caption, true) &&
    isSectionPositiveInt(value.link_version)
  );
}
export function isSectionBacklinkGroupPage(value: unknown): value is SectionBacklinkGroupPage {
  if (!isSectionRecord(value)) return false;
  if (
    !isExactSectionKeys(value, [
      "note_id",
      "rev",
      "parser_version",
      "anchor",
      "source_count",
      "entries",
      "next_cursor",
      "has_more",
    ])
  )
    return false;
  if (
    !isCanonicalSectionUuid(value.note_id) ||
    !isSectionPositiveInt(value.rev) ||
    !isSectionString(value.parser_version, 64) ||
    !(value.parser_version as string).length
  )
    return false;
  if (!isSectionAnchorMeta(value.anchor, false)) return false;
  if (!isSectionPositiveInt(value.source_count)) return false;
  if (!Array.isArray(value.entries) || !value.entries.every(isSectionBacklinkEntry)) return false;
  if (typeof value.has_more !== "boolean") return false;
  const cursor = value.next_cursor;
  if (
    cursor !== null &&
    !(typeof cursor === "string" && cursor.length > 0 && cursor.length <= 2048)
  )
    return false;
  if (value.has_more !== (cursor !== null)) return false;
  const anchorId = (value.anchor as Record<string, unknown>).anchor_id;
  return value.entries.every(
    (entry) => (entry as SectionBacklinkEntry).target_anchor_id === anchorId,
  );
}
export function isSectionBacklinksSummaryOrPage(
  value: unknown,
): value is SectionBacklinksSummary | SectionBacklinkGroupPage {
  return isSectionBacklinksSummary(value) || isSectionBacklinkGroupPage(value);
}
export type AgentModelChoice =
  | { engine: "local" }
  | {
      engine: "llm";
      expected_config_id?: string | null;
      model: string;
      reasoning_effort?: ReasoningEffort | null;
    };
export interface AuthSettings {
  signup_enabled: boolean;
  rev: number;
}
export interface AdminUser {
  id: string;
  username: string;
  display_name: string;
  disabled: boolean;
}
export interface McpToken {
  id: string;
  label: string;
  note_ids: string[];
  scopes: string[];
  scope_type: "notes" | "workspace";
  expires: string;
  revoked: boolean;
}
export type EmbeddingBackend = "minilm" | "external_api";
export interface EmbeddingSettings {
  backend: EmbeddingBackend;
  external_enabled: boolean;
  provider: string;
  base_url: string;
  base_url_present: boolean;
  base_url_host: string;
  model: string;
  dimension: number;
  api_key_present: boolean;
  api_key_version: number | null;
  allow_loopback: boolean;
  active_generation_compatible: boolean;
  requires_generation_cutover: boolean;
  compatibility_reason: "compatible" | "no_active_generation" | "generation_switch_required";
  live_http_enabled: boolean;
}
export interface EmbeddingSettingsUpdate {
  backend: EmbeddingBackend;
  external_enabled: boolean;
  provider: string;
  base_url: string;
  model: string;
  dimension: number;
  api_key?: string;
  clear_api_key?: boolean;
  allow_loopback: boolean;
}
export type VoiceLanguage = "auto" | "ko" | "en";
export interface VoiceSettings {
  enabled: boolean;
  base_url: string;
  model: string;
  language: VoiceLanguage;
  api_key_present: boolean;
  api_key_version: number | null;
  api_key_readable: boolean;
  needs_rotation: boolean;
}
export interface VoiceSettingsUpdate {
  enabled: boolean;
  base_url: string;
  model: string;
  language?: VoiceLanguage;
  api_key?: string;
  clear_api_key?: boolean;
}
export interface VoiceAvailability {
  enabled: boolean;
  ready: boolean;
  config_version: string | null;
}
export interface VoiceTranscript {
  text: string;
}
export interface MeetingSettings {
  enabled: boolean;
  provider: string;
  language: string;
  config_version: number | null;
  api_key_present: boolean;
  api_key_version: number | null;
  api_key_readable: boolean;
  needs_rotation: boolean;
}
export interface MeetingSettingsUpdate {
  enabled: boolean;
  api_key?: string;
  clear_api_key?: boolean;
}
export type MeetingFormat = "webm" | "ogg" | "mp4" | "wav";
export interface MeetingPreflight {
  enabled: boolean;
  ready: boolean;
  config_version: number | null;
  provider: string;
  language: string;
  recipient: string;
  supports_diarization: boolean;
  diarization_default: boolean;
  formats: MeetingFormat[];
  max_duration_ms: number;
  max_bytes: number;
  max_part_bytes: number;
  max_parts: number;
  limits: {
    max_bytes: number;
    max_duration_ms: number;
    part_max_bytes: number;
    max_parts: number;
  };
  retention: string;
  audio_expiry_hours: number;
  draft_expiry_days: number;
  consent_version: number;
  note_id: string;
}
export type MeetingState =
  | "uploading"
  | "sealed"
  | "queued"
  | "processing"
  | "ready"
  | "cancelled"
  | "failed"
  | "outcome_unknown"
  | "expired";
export interface MeetingRecording {
  workspace_id: string;
  id: string;
  note_id: string;
  state: MeetingState;
  format: MeetingFormat;
  diarize: boolean;
  total_bytes: number;
  duration_ms: number;
  revision: number;
  config_version: number;
  consent_version: number;
  manifest_sha256: string | null;
  expires_at: string;
  draft_expires_at: string;
  error_code: string | null;
  audio_present: boolean;
}
export interface MeetingTranscriptSegment {
  speaker_id: string;
  start_ms: number;
  end_ms: number;
  text: string;
}
export interface MeetingTranscript {
  segments: MeetingTranscriptSegment[];
  speaker_labels: Record<string, string>;
  draft_expires_at: string;
}
export interface MeetingStatus extends MeetingRecording {
  acknowledged_parts: number[];
  acknowledged_ranges: number[][];
  transcript: MeetingTranscript | null;
}
export interface MeetingPartAck {
  ordinal: number;
  bytes: number;
  sha256: string;
  acknowledged: boolean;
  duplicate: boolean;
}
export interface MeetingCreateRequest {
  format: MeetingFormat;
  diarize: boolean;
  participant_consent: true;
  consent_version?: number;
  idempotency_key?: string;
}
export interface MeetingTranscribeRequest {
  manifest_sha256: string;
  config_version: number;
  provider_consent: true;
  retry_uncertain?: boolean;
}
export interface MeetingLabelsUpdate {
  revision: number;
  labels: Record<string, string>;
}
export interface MeetingLabelsResult {
  workspace_id: string;
  note_id: string;
  id: string;
  revision: number;
  speaker_labels: Record<string, string>;
}
export interface MeetingAudioDeleteResult {
  ok: boolean;
  workspace_id: string;
  note_id: string;
  id: string;
  state: MeetingState;
  audio_deleted: boolean;
  audio_present: boolean;
}
export type MeetingAdoptionMode = "append" | "create";
export interface MeetingAdoptionAppendRequest {
  mode: "append";
  target_note_id: string;
  expected_note_revision: number;
  expected_recording_revision: number;
}
export interface MeetingAdoptionCreateRequest {
  mode: "create";
  title: string;
  expected_recording_revision: number;
}
export type MeetingAdoptionPreviewRequest =
  MeetingAdoptionAppendRequest | MeetingAdoptionCreateRequest;
export type MeetingAdoptionCommitRequest =
  | (MeetingAdoptionAppendRequest & { proposal_digest: string; human_confirmed: true })
  | (MeetingAdoptionCreateRequest & { proposal_digest: string; human_confirmed: true });
export interface MeetingAdoptionPreview {
  mode: MeetingAdoptionMode;
  workspace_id: string;
  recording_id: string;
  recording_revision: number;
  target_note_id: string | null;
  expected_note_revision: number | null;
  title: string;
  markdown: string;
  rendered_sha256: string;
  audience_digest: string;
  proposal_digest: string;
  target_readers: number;
  public_read: boolean;
  restricted: boolean;
  has_share_links: boolean;
  has_direct_shares: boolean;
  has_grants: boolean;
  collaborative: boolean;
}
export interface MeetingAdoptionCommitResult {
  ok: true;
  mode: MeetingAdoptionMode;
  workspace_id: string;
  recording_id: string;
  recording_revision: number;
  note_id: string;
  revision: number;
  title: string;
  rendered_sha256: string;
  proposal_digest: string;
}
const meetingAdoptionPreviewKeys = new Set([
  "mode",
  "workspace_id",
  "recording_id",
  "recording_revision",
  "target_note_id",
  "expected_note_revision",
  "title",
  "markdown",
  "rendered_sha256",
  "audience_digest",
  "proposal_digest",
  "target_readers",
  "public_read",
  "restricted",
  "has_share_links",
  "has_direct_shares",
  "has_grants",
  "collaborative",
]);
const meetingAdoptionCommitResultKeys = new Set([
  "ok",
  "mode",
  "workspace_id",
  "recording_id",
  "recording_revision",
  "note_id",
  "revision",
  "title",
  "rendered_sha256",
  "proposal_digest",
]);
function isMeetingAdoptionRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isMeetingAdoptionSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
function isMeetingAdoptionText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function isMeetingAdoptionPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function isMeetingAdoptionNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function isMeetingAdoptionPreview(value: unknown): value is MeetingAdoptionPreview {
  if (!isMeetingAdoptionRecord(value)) return false;
  const item = value;
  if (
    Object.keys(item).length !== meetingAdoptionPreviewKeys.size ||
    Object.keys(item).some((key) => !meetingAdoptionPreviewKeys.has(key)) ||
    (item.mode !== "append" && item.mode !== "create") ||
    !isMeetingAdoptionText(item.workspace_id) ||
    !isMeetingAdoptionText(item.recording_id) ||
    !isMeetingAdoptionPositiveInt(item.recording_revision) ||
    !isMeetingAdoptionText(item.title) ||
    typeof item.markdown !== "string" ||
    item.markdown.length === 0 ||
    !isMeetingAdoptionSha256(item.rendered_sha256) ||
    !isMeetingAdoptionSha256(item.audience_digest) ||
    !isMeetingAdoptionSha256(item.proposal_digest) ||
    !isMeetingAdoptionNonNegativeInt(item.target_readers) ||
    typeof item.public_read !== "boolean" ||
    typeof item.restricted !== "boolean" ||
    typeof item.has_share_links !== "boolean" ||
    typeof item.has_direct_shares !== "boolean" ||
    typeof item.has_grants !== "boolean" ||
    typeof item.collaborative !== "boolean"
  ) {
    return false;
  }
  if (item.mode === "append") {
    return (
      isMeetingAdoptionText(item.target_note_id) &&
      isMeetingAdoptionPositiveInt(item.expected_note_revision)
    );
  }
  return item.target_note_id === null && item.expected_note_revision === null;
}
export function isMeetingAdoptionCommitResult(
  value: unknown,
): value is MeetingAdoptionCommitResult {
  if (!isMeetingAdoptionRecord(value)) return false;
  const item = value;
  return (
    Object.keys(item).length === meetingAdoptionCommitResultKeys.size &&
    Object.keys(item).every((key) => meetingAdoptionCommitResultKeys.has(key)) &&
    item.ok === true &&
    (item.mode === "append" || item.mode === "create") &&
    isMeetingAdoptionText(item.workspace_id) &&
    isMeetingAdoptionText(item.recording_id) &&
    isMeetingAdoptionPositiveInt(item.recording_revision) &&
    isMeetingAdoptionText(item.note_id) &&
    isMeetingAdoptionPositiveInt(item.revision) &&
    isMeetingAdoptionText(item.title) &&
    isMeetingAdoptionSha256(item.rendered_sha256) &&
    isMeetingAdoptionSha256(item.proposal_digest)
  );
}
export interface AwarenessSettings {
  opt_out: boolean;
  deployment_enabled: boolean;
  scope: "editors_only";
}
export interface AwarenessSettingsUpdate {
  opt_out: boolean;
}
export interface AdoptionPreviewSourcePrecondition {
  note_id: string;
  revision: number;
  body_sha256: string;
}
export type AdoptionPreviewMode = "append" | "replace_body";
export interface AdoptionAudienceShareLinkScope {
  kind: "share_link";
  scope_type: "note" | "workspace";
  access_mode: "public_read" | "invite";
  role: "viewer" | "editor";
  expires: string | null;
}
export interface AdoptionAudienceMcpDelegationScope {
  kind: "mcp_delegation";
  scope_type: "notes" | "workspace";
  role: "viewer" | "editor";
  scopes: ("read" | "search" | "links")[];
  expires: string | null;
}
export type AdoptionAudienceScope =
  AdoptionAudienceShareLinkScope | AdoptionAudienceMcpDelegationScope;
export interface AdoptionAudienceDiff {
  source_common_readers: number;
  target_readers: number;
  added_readers: number;
  added_editors: number;
  added_link_scopes: AdoptionAudienceScope[];
  public_read: boolean;
}
export interface AdoptionPreviewProposal {
  workspace_id: string;
  derived_artifact_id: string;
  derived_artifact_version: number;
  derived_payload_sha256: string;
  generator_version: string;
  rule_version: string;
  schema_version: string;
  canonical_target_note_id: string;
  expected_target_revision: number;
  expected_revision: number;
  expected_target_body_sha256: string;
  expected_manual_annotations_rev: number;
  mode: AdoptionPreviewMode;
  proposed_body_sha256: string;
  unified_diff: string;
  diff_sha256: string;
  preserves_bom: boolean;
  line_ending: string;
  ends_with_newline: boolean;
  source_preconditions: AdoptionPreviewSourcePrecondition[];
  required_access_version: number;
  manual_annotations_untouched: boolean;
  requires_human_confirmation: boolean;
  automatic_write_allowed: boolean;
  sharing_policy_gate_pending: boolean;
  execution_status: string;
  proposal_digest: string;
  confirmation_digest: string;
  audience_diff_digest: string;
  declassification_required: boolean;
  audience_diff: AdoptionAudienceDiff;
}
export interface AdoptionPreviewResponse {
  proposal: AdoptionPreviewProposal;
}
export interface AdoptionPreviewRequest {
  derived_artifact_id: string;
  derived_artifact_version: number;
  canonical_target_note_id: string;
  expected_revision: number;
  mode: AdoptionPreviewMode;
}
export interface AdoptionConfirmRequest {
  derived_artifact_id: string;
  derived_artifact_version: number;
  canonical_target_note_id: string;
  expected_revision: number;
  confirmation_digest: string;
  audience_diff_digest: string;
  mode: AdoptionPreviewMode;
  human_confirmed: true;
  auto_apply: false;
  modify_manual_annotations: false;
  declassification_confirmed: boolean;
}
export interface AdoptionConfirmResult {
  status: "committed";
  execution_status: "committed";
  proposal_digest: string;
  confirmation_digest: string;
  audience_diff_digest: string;
  declassification_required: boolean;
  declassification_confirmed: boolean;
  target_note_id: string;
  derived_artifact_id: string;
  derived_artifact_version: number;
  mode: AdoptionPreviewMode;
  expected_revision: number;
  revision: number;
}
export interface DerivedArtifact {
  id: string;
  version: number;
  kind: string;
  status: string;
  rule_version: string;
  schema_version: string;
  payload_sha256: string;
  payload: {
    title: string;
    markdown: string;
    signals?: unknown[];
    interpretation?: string;
    untrusted_data?: boolean;
    [key: string]: unknown;
  };
  untrusted_data?: boolean;
  dependency_graph?: {
    id: string;
    version: number;
    dependencies: { id: string; version: number }[];
  }[];
  sources?: {
    note_id: string;
    revision: number;
    content_sha256: string;
    projection_sha256: string;
    sections?: unknown[];
  }[];
}
export interface IssuedMcpToken {
  id: string;
  token: string;
  note_ids: string[];
  scopes: string[];
  scope_type: "notes" | "workspace";
  workspace_id: string;
}
export interface WikiClient {
  (path: "/notes", options?: ClientOptions & { method?: "GET" }): Promise<NoteSummary[]>;
  (
    path: "/shared-notes",
    options?: ClientOptions & { method?: "GET" },
  ): Promise<SharedNoteSummary[]>;
  (path: "/workspaces", options?: ClientOptions & { method?: "GET" }): Promise<WorkspaceSummary[]>;
  (path: "/saved-searches", options?: ClientOptions & { method?: "GET" }): Promise<SavedSearch[]>;
  (
    path: "/saved-searches",
    options: ClientOptions & { method: "POST"; body: SavedSearchCreate },
  ): Promise<SavedSearch>;
  (
    path: `/saved-searches/${string}`,
    options: ClientOptions & { method: "PATCH"; body: SavedSearchUpdate },
  ): Promise<SavedSearch>;
  (
    path: `/saved-searches/${string}`,
    options: ClientOptions & { method: "DELETE" },
  ): Promise<SavedSearchDelete>;
  (path: "/status", options?: ClientOptions): Promise<Status>;
  (path: "/organization/settings", options?: ClientOptions): Promise<Policy>;
  (path: "/jev/settings", options?: ClientOptions): Promise<JevPolicy>;
  (
    path: "/settings/embedding",
    options?: ClientOptions & { method?: "GET" },
  ): Promise<EmbeddingSettings>;
  (
    path: "/settings/embedding",
    options: ClientOptions & { method: "PUT"; body: EmbeddingSettingsUpdate },
  ): Promise<EmbeddingSettings>;
  (
    path: "/settings/awareness",
    options?: ClientOptions & { method?: "GET" },
  ): Promise<AwarenessSettings>;
  (
    path: "/settings/awareness",
    options: ClientOptions & { method: "PUT"; body: AwarenessSettingsUpdate },
  ): Promise<AwarenessSettings>;
  (path: "/settings/voice", options?: ClientOptions & { method?: "GET" }): Promise<VoiceSettings>;
  (
    path: "/settings/voice",
    options: ClientOptions & { method: "PUT"; body: VoiceSettingsUpdate },
  ): Promise<VoiceSettings>;
  (
    path: `/notes/${string}/transcribe`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<VoiceAvailability>;
  (
    path: `/notes/${string}/transcribe`,
    options: ClientOptions & { method: "POST"; body: Blob },
  ): Promise<VoiceTranscript>;
  (
    path: "/settings/meetings",
    options?: ClientOptions & { method?: "GET" },
  ): Promise<MeetingSettings>;
  (
    path: "/settings/meetings",
    options: ClientOptions & { method: "PUT"; body: MeetingSettingsUpdate },
  ): Promise<MeetingSettings>;
  (
    path: `/notes/${string}/meetings/preflight`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<MeetingPreflight>;
  (
    path: `/notes/${string}/meetings`,
    options: ClientOptions & { method: "POST"; body: MeetingCreateRequest },
  ): Promise<MeetingRecording>;
  (
    path: `/meetings/${string}/parts/${string}`,
    options: ClientOptions & { method: "PUT"; body: Blob },
  ): Promise<MeetingPartAck>;
  (
    path: `/meetings/${string}`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<MeetingStatus>;
  (
    path: `/meetings/${string}`,
    options: ClientOptions & { method: "DELETE" },
  ): Promise<{ ok: boolean; id: string; workspace_id: string; note_id: string }>;
  (
    path: `/meetings/${string}/finalize`,
    options: ClientOptions & { method: "POST"; body: { duration_ms: number } },
  ): Promise<MeetingRecording>;
  (
    path: `/meetings/${string}/transcribe`,
    options: ClientOptions & { method: "POST"; body: MeetingTranscribeRequest },
  ): Promise<MeetingRecording>;
  (
    path: `/meetings/${string}/labels`,
    options: ClientOptions & { method: "PATCH"; body: MeetingLabelsUpdate },
  ): Promise<MeetingLabelsResult>;
  (
    path: `/meetings/${string}/audio`,
    options: ClientOptions & { method: "DELETE" },
  ): Promise<MeetingAudioDeleteResult>;
  (
    path: `/meetings/${string}/adopt/preview`,
    options: ClientOptions & { method: "POST"; body: MeetingAdoptionPreviewRequest },
  ): Promise<MeetingAdoptionPreview>;
  (
    path: `/meetings/${string}/adopt`,
    options: ClientOptions & { method: "POST"; body: MeetingAdoptionCommitRequest },
  ): Promise<MeetingAdoptionCommitResult>;
  (
    path: "/session" | "/login" | "/signup" | "/setup/bootstrap" | "/setup/owner",
    options?: ClientOptions,
  ): Promise<SessionInfo>;
  (
    path: "/setup/status",
    options?: ClientOptions,
  ): Promise<{ enabled: boolean; signup_enabled?: boolean }>;
  (path: "/logout" | "/reindex", options?: ClientOptions): Promise<{ ok: boolean }>;
  (path: "/graph", options?: ClientOptions): Promise<Graph>;
  (
    path: "/agent/run",
    options: ClientOptions & {
      method: "POST";
      onAgentProgress: (event: AgentRunProgress) => void;
    },
  ): Promise<AgentRunResponse>;
  (path: "/preview", options?: ClientOptions): Promise<{ html: string }>;
  (path: "/preview-blocks", options?: ClientOptions): Promise<{ html: string[] }>;
  (path: "/import", options?: ClientOptions): Promise<{ created: string[] }>;
  (
    path: `/notes/${string}/headings`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<HeadingListResult>;
  (
    path: `/notes/${string}/headings/${string}`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<HeadingAnchorResult>;
  (
    path: `/notes/${string}/section-backlinks${string}`,
    options?: ClientOptions & { method?: "GET" },
  ): Promise<SectionBacklinksResult>;
  (
    path: `/notes/${string}/section-links`,
    options: ClientOptions & { method: "POST"; body: SectionLinkCreateRequest },
  ): Promise<SectionLink>;
  (
    path: `/notes/${string}/section-links/${string}`,
    options: ClientOptions & { method: "PATCH"; body: SectionLinkUpdateRequest },
  ): Promise<SectionLink>;
  (
    path: `/notes/${string}/section-links/${string}`,
    options: ClientOptions & { method: "DELETE"; body: SectionLinkDeleteRequest },
  ): Promise<SectionLinkDelete>;
  <T = unknown>(path: string, options?: ClientOptions): Promise<T>;
}
export interface SessionBindings {
  getCsrf: () => string | null;
  getWorkspaceId?: () => string | null;
  onUnauthorized?: () => void;
  onSemantic?: (available: boolean) => void;
}
export type ClientFactory = (bindings: SessionBindings) => WikiClient;
/** Desktop implementations must implement this port, never expose raw IPC. */
export interface WorkspaceService {
  refresh(): Promise<{
    notes: NoteSummary[];
    status: Status;
    policy: Policy;
    jev: JevPolicy | null;
  }>;
  save(
    note: Pick<Note, "title"> & { id?: string | null; rev?: number; parent_id?: string | null },
    body: string,
  ): Promise<Note>;
}
