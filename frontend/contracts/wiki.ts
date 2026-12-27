/** Shared wire data. IDs are opaque; Markdown is an unnormalized UTF-8 string. */
export interface NoteSummary {
  id: string;
  title: string;
  rev: number;
  indexed: number;
  updated: string;
  notebook?: string;
  parent_id?: string | null;
}
export interface Note extends NoteSummary {
  body: string;
  deleted?: boolean;
}
export interface EditorDocument {
  notebook?: string;
  id: string | null;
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
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
}
export interface WikiClient {
  (path: "/notes", options?: ClientOptions & { method?: "GET" }): Promise<NoteSummary[]>;
  (path: "/status", options?: ClientOptions): Promise<Status>;
  (path: "/organization/settings", options?: ClientOptions): Promise<Policy>;
  (path: "/jev/settings", options?: ClientOptions): Promise<JevPolicy>;
  (
    path: "/session" | "/login" | "/setup/bootstrap" | "/setup/owner",
    options?: ClientOptions,
  ): Promise<{ csrf: string }>;
  (path: "/setup/status", options?: ClientOptions): Promise<{ enabled: boolean }>;
  (path: "/logout" | "/reindex", options?: ClientOptions): Promise<{ ok: boolean }>;
  (path: "/graph", options?: ClientOptions): Promise<Graph>;
  (path: "/preview", options?: ClientOptions): Promise<{ html: string }>;
  (path: "/preview-blocks", options?: ClientOptions): Promise<{ html: string[] }>;
  (path: "/import", options?: ClientOptions): Promise<{ created: string[] }>;
  <T = unknown>(path: string, options?: ClientOptions): Promise<T>;
}
export interface SessionBindings {
  getCsrf: () => string | null;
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
    note: Pick<Note, "title"> & { id?: string | null; rev?: number },
    body: string,
  ): Promise<Note>;
}
