/** Shared wire data. IDs are opaque; Markdown is an unnormalized UTF-8 string. */
export interface NoteSummary {
  id: string;
  title: string;
  rev: number;
  indexed: number;
  updated: string;
  notebook?: string;
  parent_id?: string | null;
  icon?: string;
  cover?: string;
}
export interface Note extends NoteSummary {
  body: string;
  deleted?: boolean;
}
export interface EditorDocument {
  notebook?: string;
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
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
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
export interface AgentStep {
  tool: string;
  label: string;
  status: "done" | "running" | "error";
  detail: string;
}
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
}
export interface AgentSettings {
  enabled: boolean;
  base_url: string;
  model: string;
  has_api_key: boolean;
}
export type DatabasePropertyType =
  "text" | "select" | "multi_select" | "number" | "date" | "checkbox" | "url";
export type DatabaseViewType = "table" | "board" | "gallery" | "list";
export interface DatabaseSelectOption {
  value: string;
  color: "gray" | "blue" | "green" | "yellow" | "red" | "purple" | "pink" | "orange";
}
export interface DatabaseProperty {
  id: string;
  name: string;
  type: DatabasePropertyType;
  options?: DatabaseSelectOption[];
}
export interface DatabaseSummary {
  id: string;
  workspace_id: string;
  name: string;
  icon: string;
  description: string;
  properties: DatabaseProperty[];
  default_view: DatabaseViewType;
  row_count?: number;
  created: string;
  updated: string;
}
export interface DatabaseRow {
  id: string;
  database_id: string;
  note_id: string | null;
  title: string;
  icon: string;
  cover: string;
  values: Record<string, unknown>;
  position: number;
  created: string;
  updated: string;
}
export interface DatabaseDetail {
  page: number;
  database: DatabaseSummary;
  rows: DatabaseRow[];
}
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
  (path: "/status", options?: ClientOptions): Promise<Status>;
  (path: "/organization/settings", options?: ClientOptions): Promise<Policy>;
  (path: "/jev/settings", options?: ClientOptions): Promise<JevPolicy>;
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
  (path: "/preview", options?: ClientOptions): Promise<{ html: string }>;
  (path: "/preview-blocks", options?: ClientOptions): Promise<{ html: string[] }>;
  (path: "/import", options?: ClientOptions): Promise<{ created: string[] }>;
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
