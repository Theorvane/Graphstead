import type {
  AgentCitation,
  AgentLiveEnd,
  AgentLiveStart,
  AgentRunProgress,
  AgentRunResponse,
  AgentRunStage,
  AgentStep,
  AgentStepKind,
  AgentSuggestedLink,
  AgentTaskItem,
  ChatScope,
  ProposalRef,
  ProposalStatus,
} from "../../contracts/wiki";

const MAX_FRAME_BYTES = 4_096;
const MAX_RESULT_BYTES = 4_194_304;
const MAX_RECORDS = 128;
const MAX_STREAM_BYTES = 4_718_592;
const MAX_LIVE_STEPS = 16;
const IDLE_TIMEOUT_MS = 35_000;

const STAGES = new Set<AgentRunStage>([
  "preparing",
  "choosing",
  "continuing",
  "searching",
  "generating",
  "saving",
  "recovering",
]);
const STEP_KINDS = new Set<AgentStepKind>([
  "search",
  "read",
  "list",
  "tree",
  "graph",
  "collection",
  "tasks",
  "propose",
  "reasoning",
  "synth",
  "fallback",
  "error",
]);
const TOOL_KINDS: Record<string, AgentStepKind> = {
  get_workspace_info: "list",
  list_notes: "list",
  read_note: "read",
  search_notes: "search",
  get_graph_neighbors: "graph",
  get_backlinks: "graph",
  list_collections: "collection",
  extract_tasks: "tasks",
  get_page_tree: "tree",
  get_collection_schema: "collection",
  query_collection_items: "collection",
  list_note_templates: "list",
  get_note_template: "read",
  create_page: "propose",
  update_page: "propose",
  move_page: "propose",
  trash_page: "propose",
  create_collection: "propose",
  add_collection_property: "propose",
  create_collection_item: "propose",
  update_collection_item: "propose",
  delete_collection_item: "propose",
  create_note_template: "propose",
  update_note_template: "propose",
  delete_note_template: "propose",
  create_page_from_template: "propose",
  hybrid_search: "search",
  graph_neighbors: "graph",
  link_matcher: "graph",
  llm_synthesis: "synth",
  tools_fallback: "fallback",
  llm_fallback: "fallback",
  reasoning: "reasoning",
  unknown_tool: "error",
  tool_error: "error",
};
const LIVE_TOOLS = new Set(Object.keys(TOOL_KINDS).filter((tool) => tool !== "reasoning"));
const ACTIONS = new Set([
  "ask",
  "summarize",
  "suggest_links",
  "extract_tasks",
  "draft",
  "continue",
  "improve",
  "translate",
  "shorten",
  "expand",
]);
const MODES = new Set(["local_rag", "llm_rag"]);
const SCOPES = new Set<ChatScope>(["note", "workspace", "graph", "chat"]);
const PROPOSAL_STATUSES = new Set<ProposalStatus>([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ERRORS = new Set([
  "401\u0000Login required",
  "403\u0000Workspace membership required",
  "403\u0000Source access revoked",
  "403\u0000Select a page in this workspace",
  "403\u0000Graph seed page is unavailable",
  "409\u0000Source access changed",
  "409\u0000Agent settings changed",
  "409\u0000Agent settings changed. Please retry.",
  "409\u0000Selected reasoning effort is unavailable",
  "409\u0000Selected model is unavailable",
  "409\u0000Select a model first",
  "409\u0000Graph is too large to verify",
  "409\u0000session_busy",
  "409\u0000session_stale",
  "409\u0000turn_id_conflict",
  "409\u0000proposal_stale",
  "404\u0000Session not found",
  "429\u0000Agent busy. Try again later.",
  "429\u0000Model catalog unavailable",
  "502\u0000Model catalog unavailable",
  "503\u0000Model catalog unavailable",
  "504\u0000Model catalog unavailable",
  "503\u0000chat_unavailable",
  "504\u0000Agent timed out",
  "400\u0000Invalid agent request",
]);

const RESULT_FIELDS = [
  "mode",
  "source_truncated",
  "replace_allowed",
  "action",
  "steps",
  "answer",
  "insertable_markdown",
  "suggested_title",
  "citations",
  "suggested_links",
  "tasks",
] as const;
const RESULT_KEYS = new Set<string>([...RESULT_FIELDS, "session", "turn_id", "proposal"]);

export class AgentRunStreamError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AgentRunStreamError";
    this.status = status;
    this.code = code;
  }
}

export { AgentRunStreamError as AgentRunStreamFailure };

class InvalidRecord extends Error {}
type ProgressResult = { done: AgentRunResponse | null };

function uncertain(): AgentRunStreamError {
  return new AgentRunStreamError("Request failed", 0, "REQUEST_FAILED");
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (
    reason &&
    typeof reason === "object" &&
    "name" in reason &&
    (reason as { name?: unknown }).name === "AbortError"
  ) {
    return reason as Error;
  }
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set<string>([...required, ...optional]);
  for (const key of required) {
    if (!own(value, key)) return false;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function withinCodePoints(value: unknown, limit: number): value is string {
  if (typeof value !== "string") return false;
  let count = 0;
  for (const _char of value) {
    count += 1;
    if (count > limit) return false;
  }
  return true;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function validStepKind(value: unknown): value is AgentStepKind {
  return typeof value === "string" && STEP_KINDS.has(value as AgentStepKind);
}

function validateToolKind(tool: string, kind: AgentStepKind): boolean {
  return TOOL_KINDS[tool] === kind;
}

function validateLiveStart(value: unknown): AgentLiveStart {
  if (!isRecord(value)) throw new InvalidRecord();
  if (!exactKeys(value, ["tool", "label", "kind", "status", "detail"])) {
    throw new InvalidRecord();
  }
  const { tool, label, kind, status, detail } = value;
  if (!isString(tool) || !LIVE_TOOLS.has(tool)) throw new InvalidRecord();
  if (!withinCodePoints(label, 80) || label.length === 0) throw new InvalidRecord();
  if (!validStepKind(kind) || !validateToolKind(tool, kind)) throw new InvalidRecord();
  if (status !== "running" || detail !== "") throw new InvalidRecord();
  return { tool, label, kind, status: "running", detail: "" };
}

function validateLiveEnd(value: unknown, open: { tool: string; kind: string }): AgentLiveEnd {
  if (!isRecord(value)) throw new InvalidRecord();
  if (
    !exactKeys(
      value,
      ["tool", "label", "kind", "status", "detail", "duration_ms"],
      ["target", "partial"],
    )
  ) {
    throw new InvalidRecord();
  }
  const { tool, label, kind, status, detail, duration_ms } = value;
  if (!isString(tool) || tool !== open.tool) throw new InvalidRecord();
  if (!withinCodePoints(label, 80) || label.length === 0) throw new InvalidRecord();
  if (!validStepKind(kind) || kind !== open.kind || !validateToolKind(tool, kind)) {
    throw new InvalidRecord();
  }
  if (status !== "done" && status !== "error") throw new InvalidRecord();
  if (!withinCodePoints(detail, 120)) throw new InvalidRecord();
  if (
    typeof duration_ms !== "number" ||
    !Number.isInteger(duration_ms) ||
    duration_ms < 0 ||
    duration_ms > 120_000
  ) {
    throw new InvalidRecord();
  }
  if (own(value, "target")) {
    if (!withinCodePoints(value.target, 80) || value.target.length === 0) {
      throw new InvalidRecord();
    }
  }
  if (own(value, "partial") && value.partial !== true) throw new InvalidRecord();
  const out: AgentLiveEnd = {
    tool,
    label,
    kind,
    status,
    detail,
    duration_ms,
  };
  if (own(value, "target")) out.target = value.target as string;
  if (own(value, "partial")) out.partial = true;
  return out;
}

function safeErrorPair(status: unknown, detail: unknown): boolean {
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599 ||
    typeof detail !== "string"
  ) {
    return false;
  }
  if (detail === "Request failed") return true;
  return SAFE_ERRORS.has(`${status}\u0000${detail}`);
}

function validateStep(value: unknown): AgentStep {
  if (!isRecord(value)) throw new InvalidRecord();
  const allowed = [
    "tool",
    "label",
    "status",
    "detail",
    "kind",
    "target",
    "duration_ms",
    "summary",
    "partial",
  ];
  for (const key of ["tool", "label", "status", "detail"]) {
    if (!own(value, key)) throw new InvalidRecord();
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new InvalidRecord();
  }
  const tool = value.tool;
  const label = value.label;
  const status = value.status;
  const detail = value.detail;
  if (!isString(tool) || tool.length === 0 || tool.length > 80) throw new InvalidRecord();
  if (!isString(label) || !withinCodePoints(label, 2_000)) throw new InvalidRecord();
  if (status !== "done" && status !== "running" && status !== "error") {
    throw new InvalidRecord();
  }
  if (!isString(detail) || !withinCodePoints(detail, 4_000)) throw new InvalidRecord();
  const out: AgentStep = { tool, label, status, detail };
  if (own(value, "kind")) {
    if (!validStepKind(value.kind)) throw new InvalidRecord();
    out.kind = value.kind;
  }
  if (own(value, "target")) {
    if (!isString(value.target) || !withinCodePoints(value.target, 2_000)) {
      throw new InvalidRecord();
    }
    out.target = value.target;
  }
  if (own(value, "duration_ms")) {
    if (
      typeof value.duration_ms !== "number" ||
      !Number.isInteger(value.duration_ms) ||
      value.duration_ms < 0 ||
      value.duration_ms > 120_000
    ) {
      throw new InvalidRecord();
    }
    out.duration_ms = value.duration_ms;
  }
  if (own(value, "summary")) {
    if (!isString(value.summary) || !withinCodePoints(value.summary, 8_000)) {
      throw new InvalidRecord();
    }
    out.summary = value.summary;
  }
  if (own(value, "partial")) {
    if (typeof value.partial !== "boolean") throw new InvalidRecord();
    out.partial = value.partial;
  }
  return out;
}

function validateCitation(value: unknown): AgentCitation {
  if (!isRecord(value)) throw new InvalidRecord();
  if (
    !exactKeys(value, ["id", "title", "heading", "anchor", "snippet", "revision"]) ||
    !isString(value.id) ||
    !isString(value.title) ||
    !isString(value.heading) ||
    !isString(value.anchor) ||
    !isString(value.snippet) ||
    typeof value.revision !== "number" ||
    !Number.isFinite(value.revision)
  ) {
    throw new InvalidRecord();
  }
  return {
    id: value.id,
    title: value.title,
    heading: value.heading,
    anchor: value.anchor,
    snippet: value.snippet,
    revision: value.revision,
  };
}

function validateSuggestedLink(value: unknown): AgentSuggestedLink {
  if (!isRecord(value)) throw new InvalidRecord();
  if (!exactKeys(value, ["id", "title", "reason"])) throw new InvalidRecord();
  if (!isString(value.id) || !isString(value.title) || !isString(value.reason)) {
    throw new InvalidRecord();
  }
  return { id: value.id, title: value.title, reason: value.reason };
}

function validateTask(value: unknown): AgentTaskItem {
  if (!isRecord(value)) throw new InvalidRecord();
  if (!exactKeys(value, ["note_id", "note_title", "text", "done"])) throw new InvalidRecord();
  if (
    !isString(value.note_id) ||
    !isString(value.note_title) ||
    !isString(value.text) ||
    typeof value.done !== "boolean"
  ) {
    throw new InvalidRecord();
  }
  return {
    note_id: value.note_id,
    note_title: value.note_title,
    text: value.text,
    done: value.done,
  };
}

function validateSession(value: unknown): NonNullable<AgentRunResponse["session"]> {
  if (!isRecord(value)) throw new InvalidRecord();
  if (!exactKeys(value, ["id", "title", "scope", "created_at", "updated_at", "msg_count", "rev"])) {
    throw new InvalidRecord();
  }
  if (
    !isString(value.id) ||
    value.id.length === 0 ||
    !isString(value.title) ||
    !isString(value.scope) ||
    !SCOPES.has(value.scope as ChatScope) ||
    !isString(value.created_at) ||
    !isString(value.updated_at) ||
    !isNonNegativeInt(value.msg_count) ||
    !isPositiveInt(value.rev)
  ) {
    throw new InvalidRecord();
  }
  return {
    id: value.id,
    title: value.title,
    scope: value.scope as ChatScope,
    created_at: value.created_at,
    updated_at: value.updated_at,
    msg_count: value.msg_count,
    rev: value.rev,
  };
}

function validateProposal(value: unknown): ProposalRef {
  if (!isRecord(value)) throw new InvalidRecord();
  if (!exactKeys(value, ["proposal_id", "turn_id", "status", "expires_at"])) {
    throw new InvalidRecord();
  }
  if (
    !isString(value.proposal_id) ||
    value.proposal_id.length === 0 ||
    value.proposal_id.length > 128 ||
    !isString(value.turn_id) ||
    !UUID_RE.test(value.turn_id) ||
    typeof value.status !== "string" ||
    !PROPOSAL_STATUSES.has(value.status as ProposalStatus) ||
    !isString(value.expires_at)
  ) {
    throw new InvalidRecord();
  }
  return {
    proposal_id: value.proposal_id,
    turn_id: value.turn_id,
    status: value.status as ProposalStatus,
    expires_at: value.expires_at,
  };
}

function validateResult(value: unknown, expectedSessionId: string | null): AgentRunResponse {
  if (!isRecord(value)) throw new InvalidRecord();
  for (const key of Object.keys(value)) {
    if (!RESULT_KEYS.has(key)) throw new InvalidRecord();
  }
  for (const field of RESULT_FIELDS) {
    if (!own(value, field)) throw new InvalidRecord();
  }
  const { mode, source_truncated, replace_allowed, action } = value;
  if (typeof mode !== "string" || !MODES.has(mode)) throw new InvalidRecord();
  if (typeof source_truncated !== "boolean" || typeof replace_allowed !== "boolean") {
    throw new InvalidRecord();
  }
  if (typeof action !== "string" || !ACTIONS.has(action)) throw new InvalidRecord();
  for (const field of ["answer", "insertable_markdown", "suggested_title"] as const) {
    if (!isString(value[field])) throw new InvalidRecord();
  }
  if (!Array.isArray(value.steps) || value.steps.length > 64) throw new InvalidRecord();
  const steps = value.steps.map(validateStep);
  if (!Array.isArray(value.citations) || value.citations.length > 512) {
    throw new InvalidRecord();
  }
  const citations = value.citations.map(validateCitation);
  if (!Array.isArray(value.suggested_links) || value.suggested_links.length > 512) {
    throw new InvalidRecord();
  }
  const suggested_links = value.suggested_links.map(validateSuggestedLink);
  if (!Array.isArray(value.tasks) || value.tasks.length > 512) throw new InvalidRecord();
  const tasks = value.tasks.map(validateTask);
  const result: AgentRunResponse = {
    mode: mode as AgentRunResponse["mode"],
    source_truncated,
    replace_allowed,
    action: action as AgentRunResponse["action"],
    steps,
    answer: value.answer as string,
    insertable_markdown: value.insertable_markdown as string,
    suggested_title: value.suggested_title as string,
    citations,
    suggested_links,
    tasks,
  };
  if (own(value, "session")) {
    result.session = validateSession(value.session);
  }
  if (own(value, "turn_id")) {
    if (!isString(value.turn_id) || !UUID_RE.test(value.turn_id)) throw new InvalidRecord();
    result.turn_id = value.turn_id;
  }
  if (own(value, "proposal")) {
    const proposal = validateProposal(value.proposal);
    if (!result.turn_id || proposal.turn_id !== result.turn_id) throw new InvalidRecord();
    result.proposal = proposal;
  }
  if (expectedSessionId) {
    if (!result.session || result.session.id.toLowerCase() !== expectedSessionId.toLowerCase()) {
      throw new InvalidRecord();
    }
    if (!result.turn_id) throw new InvalidRecord();
  }
  return result;
}

interface StreamState {
  lastId: number;
  open: { id: number; tool: string; kind: string } | null;
}

function validateEvent(
  raw: unknown,
  state: StreamState,
):
  | { type: "progress"; event: AgentRunProgress }
  | { type: "heartbeat" }
  | { type: "done"; result: AgentRunResponse }
  | { type: "error"; status: number; detail: string } {
  if (!isRecord(raw)) throw new InvalidRecord();
  const type = raw.type;
  if (typeof type !== "string") throw new InvalidRecord();
  if (type === "heartbeat") {
    if (!exactKeys(raw, ["type"])) throw new InvalidRecord();
    return { type: "heartbeat" };
  }
  if (type === "status") {
    if (!exactKeys(raw, ["type", "stage"])) throw new InvalidRecord();
    if (typeof raw.stage !== "string" || !STAGES.has(raw.stage as AgentRunStage)) {
      throw new InvalidRecord();
    }
    return { type: "progress", event: { type: "status", stage: raw.stage as AgentRunStage } };
  }
  if (type === "step_start") {
    if (!exactKeys(raw, ["type", "id", "step"])) throw new InvalidRecord();
    if (!isPositiveInt(raw.id) || raw.id > MAX_LIVE_STEPS) throw new InvalidRecord();
    if (state.open !== null || raw.id !== state.lastId + 1) throw new InvalidRecord();
    const step = validateLiveStart(raw.step);
    state.lastId = raw.id;
    state.open = { id: raw.id, tool: step.tool, kind: step.kind };
    return { type: "progress", event: { type: "step_start", id: raw.id, step } };
  }
  if (type === "step_end") {
    if (!exactKeys(raw, ["type", "id", "step"])) throw new InvalidRecord();
    if (!isPositiveInt(raw.id) || !state.open || raw.id !== state.open.id) {
      throw new InvalidRecord();
    }
    const step = validateLiveEnd(raw.step, state.open);
    state.open = null;
    return { type: "progress", event: { type: "step_end", id: raw.id, step } };
  }
  if (type === "done") {
    if (!exactKeys(raw, ["type", "result"])) throw new InvalidRecord();
    if (state.open !== null) throw new InvalidRecord();
    throw new InvalidRecord();
  }
  if (type === "error") {
    if (!exactKeys(raw, ["type", "status", "detail"])) throw new InvalidRecord();
    if (!safeErrorPair(raw.status, raw.detail)) throw new InvalidRecord();
    return { type: "error", status: raw.status as number, detail: raw.detail as string };
  }
  throw new InvalidRecord();
}

function validateDone(
  raw: Record<string, unknown>,
  state: StreamState,
  expectedSessionId: string | null,
): AgentRunResponse {
  if (!exactKeys(raw, ["type", "result"])) throw new InvalidRecord();
  if (state.open !== null) throw new InvalidRecord();
  return validateResult(raw.result, expectedSessionId);
}

function concatParts(parts: Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function stripCr(payload: Uint8Array): Uint8Array {
  if (payload.length > 0 && payload[payload.length - 1] === 0x0d) {
    return payload.subarray(0, payload.length - 1);
  }
  return payload;
}

async function readJsonFallback(
  response: Response,
  signal: AbortSignal | undefined,
  expectedSessionId: string | null,
): Promise<AgentRunResponse> {
  if (signal?.aborted) throw abortError(signal);
  const body = response.body;
  if (!body) throw uncertain();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  let finished = false;
  let abortFailure: Error | null = null;
  const onAbort = () => {
    abortFailure = abortError(signal as AbortSignal);
    void reader.cancel(abortFailure).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (abortFailure) throw abortFailure;
      const chunk = await reader.read();
      if (abortFailure) throw abortFailure;
      if (chunk.done) {
        finished = true;
        break;
      }
      const value = chunk.value;
      if (!(value instanceof Uint8Array)) throw uncertain();
      length += value.length;
      if (length > MAX_RESULT_BYTES) throw uncertain();
      parts.push(value);
    }
  } catch (err) {
    if (err instanceof AgentRunStreamError || (err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
    if (abortFailure) throw abortFailure;
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) {
      try {
        await reader.cancel();
      } catch {}
    }
    try {
      reader.releaseLock();
    } catch {}
  }
  let parsed: unknown;
  try {
    const rawBytes = concatParts(parts, length);
    if (hasUtf8Bom(rawBytes)) throw new Error("bom");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    parsed = JSON.parse(text);
  } catch {
    throw uncertain();
  }
  try {
    return validateResult(parsed, expectedSessionId);
  } catch (err) {
    if (err instanceof InvalidRecord) throw uncertain();
    throw err;
  }
}

/**
 * Read one agent run response. NDJSON progress frames are validated strictly
 * and delivered incrementally; a same-response 2xx JSON body remains valid.
 */
export async function readAgentRun(
  response: Response,
  onProgress: (event: AgentRunProgress) => void,
  signal?: AbortSignal,
  expectedSessionId?: string | null,
): Promise<AgentRunResponse> {
  if (signal?.aborted) throw abortError(signal);
  const mediaType = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const expected = expectedSessionId && expectedSessionId.length > 0 ? expectedSessionId : null;
  if (mediaType === "application/json") {
    return readJsonFallback(response, signal, expected);
  }
  if (mediaType !== "application/x-ndjson" || !response.body) throw uncertain();
  const reader = response.body.getReader();
  const state: StreamState = { lastId: 0, open: null };
  let streamFinished = false;
  let aborted = false;
  let abortFailure: Error | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const idleWaiters = new Set<() => void>();
  const abortWaiters = new Set<() => void>();

  const onAbort = () => {
    aborted = true;
    abortFailure = abortError(signal as AbortSignal);
    for (const waiter of [...abortWaiters]) waiter();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const onIdle = () => {
    for (const waiter of [...idleWaiters]) waiter();
  };
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, IDLE_TIMEOUT_MS);
  };
  const waitWithIdle = <T>(promise: Promise<T>): Promise<T> => {
    if (aborted && abortFailure) return Promise.reject(abortFailure);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        idleWaiters.delete(onIdleLocal);
        abortWaiters.delete(onAbortLocal);
      };
      const onIdleLocal = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(uncertain());
      };
      const onAbortLocal = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortFailure as Error);
      };
      idleWaiters.add(onIdleLocal);
      abortWaiters.add(onAbortLocal);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  };

  let totalBytes = 0;
  let records = 0;
  let parts: Uint8Array[] = [];
  let lineLength = 0;

  const appendParts = (bytes: Uint8Array) => {
    if (!bytes.length) return;
    lineLength += bytes.length;
    if (lineLength > MAX_RESULT_BYTES + 1) throw uncertain();
    parts.push(bytes);
  };

  const handlePayload = (rawPayload: Uint8Array): ProgressResult => {
    const payload = stripCr(rawPayload);
    if (payload.length === 0 || hasUtf8Bom(payload)) throw new InvalidRecord();
    if (payload.includes(0x0d)) throw new InvalidRecord();
    let parsed: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      parsed = JSON.parse(text);
    } catch {
      throw new InvalidRecord();
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") throw new InvalidRecord();
    const type = parsed.type;
    let outcome:
      | { type: "progress"; event: AgentRunProgress }
      | { type: "heartbeat" }
      | { type: "done"; result: AgentRunResponse }
      | { type: "error"; status: number; detail: string };
    if (type === "done") {
      if (payload.length > MAX_RESULT_BYTES) throw new InvalidRecord();
      const result = validateDone(parsed, state, expected);
      outcome = { type: "done", result };
    } else {
      if (payload.length > MAX_FRAME_BYTES) throw new InvalidRecord();
      outcome = validateEvent(parsed, state);
    }
    if (records + 1 > MAX_RECORDS) throw new InvalidRecord();
    if (totalBytes + payload.length > MAX_STREAM_BYTES) throw new InvalidRecord();
    records += 1;
    totalBytes += payload.length;
    if (outcome.type === "heartbeat") return { done: null };
    if (outcome.type === "error") {
      throw new AgentRunStreamError(outcome.detail, outcome.status);
    }
    if (outcome.type === "done") return { done: outcome.result };
    onProgress(outcome.event);
    return { done: null };
  };

  const processBytes = (bytes: Uint8Array): AgentRunResponse | null => {
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x0a) continue;
      const segment = bytes.subarray(start, index);
      appendParts(segment);
      const payloadBytes = concatParts(parts, lineLength);
      parts = [];
      lineLength = 0;
      start = index + 1;
      let outcome: ProgressResult;
      try {
        outcome = handlePayload(payloadBytes);
      } catch (err) {
        if (err instanceof InvalidRecord) throw uncertain();
        throw err;
      }
      resetIdle();
      if (outcome.done) {
        if (start < bytes.length) throw uncertain();
        return outcome.done;
      }
    }
    if (start < bytes.length) appendParts(bytes.subarray(start));
    return null;
  };

  resetIdle();
  try {
    for (;;) {
      if (aborted && abortFailure) throw abortFailure;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await waitWithIdle(reader.read());
      } catch (err) {
        if (aborted && abortFailure) throw abortFailure;
        if (err instanceof Error && err.name === "AbortError") throw err;
        if (err instanceof AgentRunStreamError) throw err;
        if (signal?.aborted) throw abortError(signal);
        throw err;
      }
      if (aborted && abortFailure) throw abortFailure;
      if (chunk.done) {
        streamFinished = true;
        break;
      }
      if (!(chunk.value instanceof Uint8Array)) throw uncertain();
      const result = processBytes(chunk.value);
      if (result) return result;
    }
    if (aborted && abortFailure) throw abortFailure;
    if (parts.length > 0 || lineLength > 0) {
      const payloadBytes = concatParts(parts, lineLength);
      parts = [];
      lineLength = 0;
      let outcome: ProgressResult;
      try {
        const parsed = (() => {
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(stripCr(payloadBytes));
            return JSON.parse(text);
          } catch {
            throw new InvalidRecord();
          }
        })();
        if (!isRecord(parsed) || parsed.type !== "done") {
          // A complete terminal error object is also accepted without a final LF.
          if (isRecord(parsed) && parsed.type === "error") {
            outcome = handlePayload(payloadBytes);
          } else {
            throw new InvalidRecord();
          }
        } else {
          outcome = handlePayload(payloadBytes);
        }
      } catch (err) {
        if (err instanceof InvalidRecord) throw uncertain();
        throw err;
      }
      resetIdle();
      if (outcome.done) return outcome.done;
    }
    throw uncertain();
  } catch (err) {
    if (err instanceof AgentRunStreamError) throw err;
    if (err instanceof Error && err.name === "AbortError") throw err;
    if (aborted && abortFailure) throw abortFailure;
    if (err instanceof InvalidRecord) throw uncertain();
    throw uncertain();
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    signal?.removeEventListener("abort", onAbort);
    idleWaiters.clear();
    abortWaiters.clear();
    if (!streamFinished) {
      try {
        await reader.cancel();
      } catch {}
    }
    try {
      reader.releaseLock();
    } catch {}
  }
}
