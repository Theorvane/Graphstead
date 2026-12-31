import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type {
  AgentActionType,
  AgentDiscardPendingResponse,
  AgentModelChoice,
  AgentModelItem,
  AgentModelList,
  AgentProvider,
  AgentProviderKind,
  AgentRecoverResponse,
  AgentRunProgress,
  AgentRunResponse,
  AgentRunStage,
  AgentSettings,
  AgentStep,
  AgentStepKind,
  ChatScope,
  EditorDocument,
  ProposalAppliedTarget,
  ProposalDetail,
  ProposalPreview,
  ProposalRef,
  ProposalStatus,
  ReasoningEffort,
  WikiClient,
} from "../contracts/wiki";
import type { CollectionField } from "../contracts/properties";
import { AgentAnswer } from "./agent-answer";
import { currentLanguage } from "./i18n";
import { errorMessage, isComposing } from "./events";
import type { useChatSessions } from "./use-chat-sessions";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

const PROPOSAL_ICONS: Record<string, string> = {
  create_page: "note",
  update_page: "pen",
  move_page: "folder",
  trash_page: "trash",
  create_collection: "table",
  add_collection_property: "plus",
  create_collection_item: "plus",
  update_collection_item: "pen",
  delete_collection_item: "trash",
  create_note_template: "source",
  update_note_template: "pen",
  delete_note_template: "trash",
  create_page_from_template: "note",
};
const PROPOSAL_WARNINGS: Record<string, string> = {
  inherits_access: "agent.warningInheritsAccess",
  changes_subtree_access: "agent.warningChangesSubtreeAccess",
  revokes_page_links: "agent.warningRevokesPageLinks",
  clears_body: "agent.warningClearsBody",
  permanent_item_delete: "agent.warningPermanentItemDelete",
  removes_from_collection: "agent.warningRemovesFromCollection",
  linked_document_unchanged: "agent.warningLinkedDocumentUnchanged",
  creates_linked_document: "agent.warningCreatesLinkedDocument",
  updates_linked_document: "agent.warningUpdatesLinkedDocument",
  linked_page_unchanged: "agent.warningLinkedDocumentUnchanged",
  creates_linked_page: "agent.warningCreatesLinkedDocument",
  updates_linked_page: "agent.warningUpdatesLinkedDocument",
  workspace_visibility: "agent.warningWorkspaceVisibility",
  excluded_photo: "agent.warningExcludedPhoto",
  existing_pages_unchanged: "agent.warningExistingPagesUnchanged",
  permanent_template_delete: "agent.warningPermanentTemplateDelete",
};
const COLLECTION_VIEW_KEYS: Record<string, string> = {
  table: "collections.viewNames.table",
  board: "collections.viewNames.board",
  gallery: "collections.viewNames.gallery",
  list: "collections.viewNames.list",
  calendar: "collections.viewNames.calendar",
};
const COLLECTION_PROP_TYPES = new Set([
  "text",
  "select",
  "multi_select",
  "number",
  "date",
  "checkbox",
  "url",
]);
const INVISIBLE_CHARS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const PROPOSAL_KINDS = new Set([
  "create_page",
  "update_page",
  "move_page",
  "trash_page",
  "create_collection",
  "add_collection_property",
  "create_collection_item",
  "update_collection_item",
  "delete_collection_item",
  "create_note_template",
  "update_note_template",
  "delete_note_template",
  "create_page_from_template",
]);
function shortId(value: string): string {
  return value.length > 12 ? value.slice(0, 8) : value;
}
function visibleContent(value: string): string {
  return value.replace(INVISIBLE_CHARS, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return `⟦U+${code.toString(16).toUpperCase().padStart(4, "0")}⟧`;
  });
}
function lineEndingKey(value: string): string {
  const crlf = (value.match(/\r\n/g) || []).length;
  const loneCr = (value.match(/\r(?!\n)/g) || []).length;
  const loneLf = (value.match(/(?<!\r)\n/g) || []).length;
  if (!crlf && !loneCr && !loneLf) return "agent.eolNone";
  if (crlf && !loneCr && !loneLf) return "agent.eolCrlf";
  if (loneCr && !crlf && !loneLf) return "agent.eolCr";
  if (loneLf && !crlf && !loneCr) return "agent.eolLf";
  return "agent.eolMixed";
}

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
const STEP_TOOL_META: Record<string, { kind: AgentStepKind; labelKey: string }> = {
  search_notes: { kind: "search", labelKey: "agent.stepToolSearchNotes" },
  hybrid_search: { kind: "search", labelKey: "agent.stepToolHybridSearch" },
  read_note: { kind: "read", labelKey: "agent.stepToolReadNote" },
  list_notes: { kind: "list", labelKey: "agent.stepToolListNotes" },
  get_workspace_info: { kind: "list", labelKey: "agent.stepToolGetWorkspaceInfo" },
  get_page_tree: { kind: "tree", labelKey: "agent.stepToolGetPageTree" },
  get_graph_neighbors: { kind: "graph", labelKey: "agent.stepToolGetGraphNeighbors" },
  get_backlinks: { kind: "graph", labelKey: "agent.stepToolGetBacklinks" },
  graph_neighbors: { kind: "graph", labelKey: "agent.stepToolGraphNeighbors" },
  link_matcher: { kind: "graph", labelKey: "agent.stepToolLinkMatcher" },
  list_collections: { kind: "collection", labelKey: "agent.stepToolListCollections" },
  get_collection_schema: { kind: "collection", labelKey: "agent.stepToolGetCollectionSchema" },
  query_collection_items: { kind: "collection", labelKey: "agent.stepToolQueryCollectionItems" },
  list_note_templates: { kind: "list", labelKey: "agent.stepToolListNoteTemplates" },
  get_note_template: { kind: "read", labelKey: "agent.stepToolGetNoteTemplate" },
  extract_tasks: { kind: "tasks", labelKey: "agent.stepToolExtractTasks" },
  create_page: { kind: "propose", labelKey: "agent.stepToolCreatePage" },
  update_page: { kind: "propose", labelKey: "agent.stepToolUpdatePage" },
  move_page: { kind: "propose", labelKey: "agent.stepToolMovePage" },
  trash_page: { kind: "propose", labelKey: "agent.stepToolTrashPage" },
  create_collection: { kind: "propose", labelKey: "agent.stepToolCreateCollection" },
  add_collection_property: { kind: "propose", labelKey: "agent.stepToolAddCollectionProperty" },
  create_collection_item: { kind: "propose", labelKey: "agent.stepToolCreateCollectionItem" },
  update_collection_item: { kind: "propose", labelKey: "agent.stepToolUpdateCollectionItem" },
  delete_collection_item: { kind: "propose", labelKey: "agent.stepToolDeleteCollectionItem" },
  create_note_template: { kind: "propose", labelKey: "agent.stepToolCreateNoteTemplate" },
  update_note_template: { kind: "propose", labelKey: "agent.stepToolUpdateNoteTemplate" },
  delete_note_template: { kind: "propose", labelKey: "agent.stepToolDeleteNoteTemplate" },
  create_page_from_template: { kind: "propose", labelKey: "agent.stepToolCreatePageFromTemplate" },
  reasoning: { kind: "reasoning", labelKey: "agent.stepToolReasoning" },
  llm_synthesis: { kind: "synth", labelKey: "agent.stepToolLlmSynthesis" },
  tools_fallback: { kind: "fallback", labelKey: "agent.stepToolToolsFallback" },
  llm_fallback: { kind: "fallback", labelKey: "agent.stepToolLlmFallback" },
  unknown_tool: { kind: "error", labelKey: "agent.stepToolUnknownTool" },
  tool_error: { kind: "error", labelKey: "agent.stepToolToolError" },
};
const STEP_KIND_META: Record<AgentStepKind, { icon: string; labelKey: string }> = {
  search: { icon: "search", labelKey: "agent.stepKindSearch" },
  read: { icon: "note", labelKey: "agent.stepKindRead" },
  list: { icon: "list", labelKey: "agent.stepKindList" },
  tree: { icon: "folder", labelKey: "agent.stepKindTree" },
  graph: { icon: "links", labelKey: "agent.stepKindGraph" },
  collection: { icon: "table", labelKey: "agent.stepKindCollection" },
  tasks: { icon: "check", labelKey: "agent.stepKindTasks" },
  propose: { icon: "pen", labelKey: "agent.stepKindPropose" },
  reasoning: { icon: "sense", labelKey: "agent.stepKindReasoning" },
  synth: { icon: "spark", labelKey: "agent.stepKindSynth" },
  fallback: { icon: "undo", labelKey: "agent.stepKindFallback" },
  error: { icon: "warn", labelKey: "agent.stepKindError" },
};
const STEP_STATUS_META: Record<
  AgentStep["status"],
  { className: string; icon: string; labelKey: string }
> = {
  done: { className: "agent-step-ok", icon: "ok", labelKey: "agent.stepStatusDone" },
  running: { className: "agent-step-running", icon: "clock", labelKey: "agent.stepStatusRunning" },
  error: { className: "agent-step-err", icon: "warn", labelKey: "agent.stepStatusError" },
};
const STAGE_KEYS: Record<AgentRunStage, string> = {
  preparing: "agent.stagePreparing",
  choosing: "agent.stageChoosing",
  continuing: "agent.stageContinuing",
  searching: "agent.stageSearching",
  generating: "agent.stageGenerating",
  saving: "agent.stageSaving",
  recovering: "agent.stageRecovering",
};
const NON_CONCRETE_TOOLS = new Set([
  "reasoning",
  "llm_synthesis",
  "tools_fallback",
  "llm_fallback",
  "unknown_tool",
  "tool_error",
]);
const FALLBACK_REASON_KEYS: Record<string, string> = {
  quota: "agent.errorQuota",
  incomplete: "agent.incomplete",
  ineligible: "agent.ineligible",
  unavailable: "agent.unavailable",
  effort: "agent.errorEffort",
  model: "agent.errorModel",
  request: "agent.errorRequest",
  auth: "agent.errorAuth",
  timeout: "agent.errorTimeout",
  network: "agent.errorNetwork",
  endpoint: "agent.errorEndpoint",
  format: "agent.errorFormat",
  provider: "agent.errorProvider",
  bridge: "agent.errorProvider",
};
const STEP_DETAIL_KEYS: Record<string, string> = {
  done: "agent.stepDetailDone",
  ok: "agent.stepDetailDone",
  unavailable: "agent.stepDetailUnavailable",
  timeout: "agent.stepDetailTimeout",
  quota: "agent.stepDetailQuota",
  auth: "agent.stepDetailAuth",
  request: "agent.stepDetailRequest",
  model: "agent.stepDetailModel",
  effort: "agent.stepDetailEffort",
  incomplete: "agent.stepDetailIncomplete",
  partial: "agent.stepPartial",
  provider: "agent.stepDetailProvider",
  network: "agent.stepDetailNetwork",
  format: "agent.stepDetailFormat",
  endpoint: "agent.stepDetailEndpoint",
  bridge: "agent.stepDetailProvider",
  fallback: "agent.stepDetailFallback",
  invalid_arguments: "agent.stepDetailInvalidArguments",
  not_allowed: "agent.stepDetailNotAllowed",
  tool_unavailable: "agent.stepDetailToolUnavailable",
  note_unavailable: "agent.stepDetailNoteUnavailable",
  result_too_large: "agent.stepDetailResultTooLarge",
  graph_too_large: "agent.stepDetailGraphTooLarge",
  limit_exceeded: "agent.stepDetailLimitExceeded",
  budget_exhausted: "agent.stepDetailBudgetExhausted",
  duplicate_call: "agent.stepDetailDuplicateCall",
  mixed_batch: "agent.stepDetailRequest",
  tool_limit_reached: "agent.stepDetailToolLimit",
  empty: "agent.stepDetailEmpty",
  no_evidence: "agent.stepDetailNoEvidence",
  draft: "agent.stepDetailDraft",
  draft_response: "agent.stepDetailDraft",
  "in progress": "agent.stepStatusRunning",
  "awaiting review": "agent.stepDetailAwaitingReview",
  "검토 대기": "agent.stepDetailAwaitingReview",
};
function fallbackReasonKey(detail: string): string | null {
  if (detail === "tool_limit_reached") return "agent.stepDetailToolLimit";
  return FALLBACK_REASON_KEYS[detail] ?? null;
}
function stepDuration(step: AgentStep): number | null {
  const value = step.duration_ms;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function formatDuration(ms: number, lang: string): string {
  if (ms >= 1000) {
    return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(ms / 1000)}s`;
  }
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 0 }).format(ms)}ms`;
}
function isStepStatus(value: string): value is AgentStep["status"] {
  return value === "done" || value === "running" || value === "error";
}

interface LiveRow {
  id: number;
  step: AgentStep;
}
type AgentActivityBaseProps = {
  chatOnly: boolean;
  isOpen: boolean;
  onToggle: () => void;
  toggleRef?: React.Ref<HTMLButtonElement>;
};
type AgentActivityProps = AgentActivityBaseProps &
  (
    | {
        live?: false;
        steps: AgentStep[];
        mode: AgentRunResponse["mode"];
      }
    | {
        live: true;
        rows: LiveRow[];
        stage: AgentRunStage | null;
        startedAt: number;
      }
  );

function AgentActivity(props: AgentActivityProps) {
  const { chatOnly, isOpen, onToggle, toggleRef } = props;
  const live = props.live === true;
  const { t } = useTranslation();
  const lang = currentLanguage();
  const rawId = useId();
  const listId = `agent-steps-${rawId.replace(/[^a-zA-Z0-9_-]/g, "") || "list"}`;
  const [elapsed, setElapsed] = useState(0);
  const startedAt = live ? props.startedAt : 0;
  useEffect(() => {
    if (!live) return;
    const update = () => setElapsed(Math.max(0, Math.round(performance.now() - startedAt)));
    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, [live, startedAt]);
  const rows: { key: string | number; step: AgentStep; liveId?: number }[] = live
    ? props.rows.map((row) => ({ key: `live-${row.id}`, step: row.step, liveId: row.id }))
    : props.steps.map((step, index) => ({ key: index, step }));
  const steps = rows.map((row) => row.step);
  const labelForStep = (step: AgentStep): string => {
    const validKind = step.kind && STEP_KINDS.has(step.kind) ? step.kind : undefined;
    const toolMeta = STEP_TOOL_META[step.tool];
    const kind = validKind ?? toolMeta?.kind ?? "error";
    const kindMeta = STEP_KIND_META[kind];
    const labelKey =
      toolMeta?.labelKey ?? (validKind ? kindMeta.labelKey : "agent.stepLabelUnknown");
    return t(labelKey as never);
  };
  const concreteDone = steps.filter(
    (step) => !NON_CONCRETE_TOOLS.has(step.tool) && step.status === "done",
  );
  const providerFailures = steps.filter(
    (step) =>
      step.status === "error" && (step.tool === "llm_fallback" || step.tool === "tools_fallback"),
  );
  const failedToolCount = steps.filter(
    (step) =>
      step.status === "error" &&
      step.tool !== "reasoning" &&
      step.tool !== "llm_fallback" &&
      step.tool !== "tools_fallback",
  ).length;
  const doneText =
    concreteDone.length > 0
      ? t((concreteDone.length === 1 ? "agent.stepsDoneOne" : "agent.stepsDoneMany") as never, {
          count: concreteDone.length,
        })
      : t("agent.stepsNeutral");
  const summaryParts = [doneText];
  if (failedToolCount > 0) {
    summaryParts.push(
      t((failedToolCount === 1 ? "agent.stepsFailedOne" : "agent.stepsFailedMany") as never, {
        count: failedToolCount,
      }),
    );
  }
  if (providerFailures.length > 0) {
    summaryParts.push(
      t(
        (providerFailures.length === 1
          ? "agent.stepsProviderFailedOne"
          : "agent.stepsProviderFailedMany") as never,
        { count: providerFailures.length },
      ),
    );
  }
  const savedSummary = summaryParts.join(" · ");
  const runningRow = live
    ? [...steps].reverse().find((step) => step.status === "running")
    : undefined;
  const liveSummary = runningRow
    ? t("agent.toolRunning", { tool: labelForStep(runningRow) })
    : live && props.stage
      ? t(STAGE_KEYS[props.stage] as never)
      : t("agent.stepsNeutral");
  const summaryText = live ? liveSummary : savedSummary;
  const allConcreteTimed =
    concreteDone.length > 0 && concreteDone.every((step) => stepDuration(step) !== null);
  const totalToolMs = allConcreteTimed
    ? concreteDone.reduce((sum, step) => sum + (stepDuration(step) ?? 0), 0)
    : null;
  const modeLabel = live
    ? ""
    : props.mode === "local_rag"
      ? t("agent.localBadge")
      : chatOnly
        ? t("agent.modeLlm")
        : t("agent.modeLlmRag");
  return (
    <div className="agent-steps-box" data-live={live ? "true" : undefined}>
      <button
        type="button"
        className="agent-steps-toggle"
        aria-expanded={isOpen}
        aria-controls={listId}
        onClick={onToggle}
        ref={toggleRef}
      >
        <span className="agent-steps-chevron" aria-hidden="true">
          <Icon name="chev" />
        </span>
        <span className="agent-steps-summary">{summaryText}</span>
        {live ? (
          <span className="agent-steps-time agent-steps-elapsed" aria-hidden="true">
            {formatDuration(elapsed, lang)}
          </span>
        ) : (
          totalToolMs !== null && (
            <span className="agent-steps-time">
              {t("agent.stepsTime", { time: formatDuration(totalToolMs, lang) })}
            </span>
          )
        )}
        {!live && modeLabel && <span className="agent-mode-tag">{modeLabel}</span>}
      </button>
      <ol id={listId} className="agent-steps-list" hidden={!isOpen}>
        {rows.map(({ key, step, liveId }) => {
          const validKind = step.kind && STEP_KINDS.has(step.kind) ? step.kind : undefined;
          const toolMeta = STEP_TOOL_META[step.tool];
          const kind = validKind ?? toolMeta?.kind ?? "error";
          const kindMeta = STEP_KIND_META[kind];
          const status = isStepStatus(step.status) ? step.status : "error";
          const statusMeta = STEP_STATUS_META[status];
          const label = labelForStep(step);
          const duration = stepDuration(step);
          const target = typeof step.target === "string" ? step.target : "";
          let targetText = "";
          if (target) {
            if (step.tool === "read_note") targetText = t("agent.stepReadTarget", { target });
            else if (step.tool === "list_notes") targetText = t("agent.stepListTarget", { target });
            else if (step.tool === "search_notes" || step.tool === "hybrid_search")
              targetText = t("agent.stepQuery", { target });
            else if (step.tool === "get_workspace_info")
              targetText = t("agent.stepListTarget", { target });
          }
          const detailRaw = typeof step.detail === "string" ? step.detail : "";
          const detailKey =
            STEP_DETAIL_KEYS[detailRaw] ??
            (step.tool === "tools_fallback" ||
            step.tool === "llm_fallback" ||
            step.tool === "tool_error" ||
            step.tool === "unknown_tool"
              ? fallbackReasonKey(detailRaw)
              : null);
          const detailText = detailKey ? t(detailKey as never) : detailRaw;
          const summary =
            step.tool === "reasoning" && typeof step.summary === "string" ? step.summary : "";
          return (
            <li
              key={key}
              className="agent-step-row"
              data-kind={kind}
              data-status={status}
              data-live-id={liveId}
            >
              <span
                className={`agent-step-status ${statusMeta.className}`}
                title={t(statusMeta.labelKey as never)}
              >
                <Icon name={statusMeta.icon} />
                <span className="agent-step-status-text">{t(statusMeta.labelKey as never)}</span>
              </span>
              <span className="agent-step-kind" aria-hidden="true">
                <Icon name={kindMeta.icon} />
              </span>
              <span className="agent-step-main">
                <span className="agent-step-heading">
                  <span className="agent-step-label">{label}</span>
                  {step.partial === true && (
                    <span className="agent-step-partial">{t("agent.stepPartial")}</span>
                  )}
                </span>
                {targetText && <span className="agent-step-target">{targetText}</span>}
                {detailText && <span className="agent-step-detail">{detailText}</span>}
                {summary && (
                  <span className="agent-step-summary">
                    <span className="agent-step-summary-label">
                      {t("agent.stepReasoningSummary")}
                    </span>{" "}
                    {summary}
                  </span>
                )}
              </span>
              {duration !== null && (
                <span className="agent-step-time">{formatDuration(duration, lang)}</span>
              )}
            </li>
          );
        })}
      </ol>
      <span className="vh" role="status" aria-live="polite" aria-atomic="true">
        {summaryText}
      </span>
    </div>
  );
}

interface ProposalReviewState {
  key: string;
  sid: string;
  turnId: string;
  proposalId: string;
  loading: boolean;
  busy: "" | "approve" | "reject";
  checking: boolean;
  collapsed: boolean;
  preview: ProposalPreview | null;
  reviewToken: string;
  expiresAt: string;
  errorKey: string;
}
interface ProposalGuard {
  key: string;
  userId: string;
  workspaceId: string;
  epoch: number;
  sid: string;
  selSeq: number;
  selSid: string | null;
}

interface AgentMessage {
  id: string;
  role: "user" | "assistant";
  prompt?: string;
  response?: AgentRunResponse;
  source?: { id: string; body: string };
  createdAt: string;
  context?: string;
  error?: string;
  turnId?: string;
  optimistic?: boolean;
}

async function payloadFingerprint(body: Readonly<Record<string, unknown>>): Promise<string> {
  const flat = {
    action: body.action,
    draft_body: body.draft_body,
    draft_title: body.draft_title,
    engine: body.engine,
    expected_config_id: body.expected_config_id,
    expected_session_rev: body.expected_session_rev,
    lang: body.lang,
    model: body.model,
    note_id: body.note_id,
    prompt: body.prompt,
    reasoning_effort: body.reasoning_effort,
    scope: body.scope,
    session_id: body.session_id,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(flat) ?? "{}");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

interface Thread {
  id: number;
  messages: AgentMessage[];
  prompt: string;
  scope: ChatScope;
}

interface LiveRunState {
  generation: number;
  sid: string;
  turnId: string;
  stage: AgentRunStage | null;
  rows: LiveRow[];
  startedAt: number;
  manualOpen: boolean | null;
}
interface LiveRunOwner {
  generation: number;
  key: string;
  epoch: number;
  sid: string;
  rev: number;
  selectionSeq: number;
  turnId: string;
  controller: AbortController;
}

export function useAgentChat() {
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [scope, setScope] = useState<ChatScope>("workspace");
  const [running, setRunning] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(new Set());
  const [agentCfg, setAgentCfg] = useState<AgentSettings | null>(null);
  const [modelChoice, setModelChoice] = useState<AgentModelChoice | null>(null);
  const [recent, setRecent] = useState<Thread[]>([]);
  const [liveRun, setLiveRunState] = useState<LiveRunState | null>(null);
  const liveRunRef = useRef<LiveRunState | null>(null);
  const liveOwnerRef = useRef<LiveRunOwner | null>(null);
  const liveGenerationRef = useRef(0);
  const lastSeqRef = useRef(0);
  const settingsSeenRef = useRef(0);
  const pending = useRef<AbortController | null>(null);
  const pendingTurnRef = useRef<{ sid: string; id: string; fingerprint: string } | null>(null);
  const stopRequestedRef = useRef<AbortController | null>(null);
  const appliedDetailSeqRef = useRef(0);

  const setLiveRun = useCallback(
    (next: LiveRunState | null | ((cur: LiveRunState | null) => LiveRunState | null)) => {
      const value = typeof next === "function" ? next(liveRunRef.current) : next;
      liveRunRef.current = value;
      setLiveRunState(value);
    },
    [],
  );

  const clearLiveRun = useCallback((generation?: number) => {
    if (generation !== undefined && liveOwnerRef.current?.generation !== generation) return;
    liveOwnerRef.current = null;
    liveRunRef.current = null;
    setLiveRunState(null);
  }, []);

  function switchChat(next?: Thread) {
    if (pending.current) return;
    const rest = recent.filter((thread) => thread !== next);
    if (messages.length || prompt.trim()) rest.unshift({ id: Date.now(), messages, prompt, scope });
    setRecent(rest.slice(0, 12));
    setMessages(next?.messages || []);
    setPrompt(next?.prompt || "");
    setScope(next?.scope || scope);
    setExpandedSteps(new Set());
  }

  function reset() {
    pending.current?.abort();
    pending.current = null;
    liveGenerationRef.current++;
    liveOwnerRef.current = null;
    liveRunRef.current = null;
    pendingTurnRef.current = null;
    stopRequestedRef.current = null;
    appliedDetailSeqRef.current = 0;
    lastSeqRef.current = 0;
    setRunning(false);
    setLiveRunState(null);
    setMessages([]);
    setRecent([]);
    setAgentCfg(null);
    setModelChoice(null);
    setPrompt("");
    setScope("workspace");
    setExpandedSteps(new Set());
  }

  return {
    messages,
    setMessages,
    prompt,
    setPrompt,
    scope,
    setScope,
    running,
    setRunning,
    expandedSteps,
    setExpandedSteps,
    recent,
    setRecent,
    agentCfg,
    setAgentCfg,
    modelChoice,
    setModelChoice,
    lastSeqRef,
    settingsSeenRef,
    pending,
    pendingTurnRef,
    stopRequestedRef,
    appliedDetailSeqRef,
    liveRun,
    liveRunRef,
    liveOwnerRef,
    liveGenerationRef,
    setLiveRun,
    clearLiveRun,
    switchChat,
    reset,
  };
}

export function AgentPanel({
  chat,
  sessions,
  full,
  onToggleFull,
  onBack,
  onNavigation,
  workspaceName,
  api,
  note,
  raw,
  canEdit,
  dirty,
  saving,
  conflict,
  onOpenNote,
  onInsertMarkdown,
  onReplaceMarkdown,
  onCreateFromDraft,
  onInsertWikiLink,
  onOpenSettings,
  onNotify,
  onActionApplied,
  settingsVersion,
  externalTrigger,
}: {
  chat: ReturnType<typeof useAgentChat>;
  sessions: ReturnType<typeof useChatSessions>;
  full: boolean;
  onToggleFull: () => void;
  onBack: () => void;
  onNavigation: () => void;
  workspaceName: string;
  api: WikiClient;
  note: EditorDocument | null;
  raw: string;
  canEdit: boolean;
  dirty: boolean;
  saving: boolean;
  conflict: boolean;
  onOpenNote: (id: string, opts?: { anchor?: string | null }) => void;
  onInsertMarkdown: (md: string) => void;
  onReplaceMarkdown: (md: string) => void;
  onCreateFromDraft: (title: string, md: string) => void;
  onInsertWikiLink: (id: string, title: string) => void;
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
  onActionApplied?: (preview: ProposalAppliedTarget) => void;
  settingsVersion: number;
  externalTrigger?: { seq: number; action: AgentActionType; prompt?: string } | null;
}) {
  const { t } = useTranslation();
  const lang = currentLanguage();
  const {
    messages,
    setMessages,
    prompt,
    setPrompt,
    scope,
    setScope,
    running,
    setRunning,
    expandedSteps,
    setExpandedSteps,
    agentCfg,
    setAgentCfg,
    modelChoice,
    setModelChoice,
    lastSeqRef,
    settingsSeenRef,
    pending,
    pendingTurnRef,
    stopRequestedRef,
    appliedDetailSeqRef,
    liveRun,
    liveRunRef,
    liveOwnerRef,
    liveGenerationRef,
    setLiveRun,
    clearLiveRun,
  } = chat;
  const input = useRef<HTMLTextAreaElement>(null);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const title = sessions.activeSession?.title || messages[0]?.prompt || t("agent.newChat");
  const activeSessionId = sessions.activeSession?.id ?? "";
  const activePending = activeSessionId ? sessions.pendingDescriptorFor(activeSessionId) : null;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [recoveringPending, setRecoveringPending] = useState(false);
  const [pendingRecoveryError, setPendingRecoveryError] = useState("");
  const liveToggleRef = useRef<HTMLButtonElement | null>(null);
  const stepToggleRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const focusHandoffKeyRef = useRef<string | null>(null);
  const followingBottomRef = useRef(true);
  const [review, setReview] = useState<ProposalReviewState | null>(null);
  const reviewRef = useRef<ProposalReviewState | null>(null);
  reviewRef.current = review;
  const [uncertainKeys, setUncertainKeys] = useState<Set<string>>(() => new Set());
  const uncertainKeysRef = useRef<Set<string>>(new Set());
  uncertainKeysRef.current = uncertainKeys;
  const [unavailableKeys, setUnavailableKeys] = useState<Set<string>>(() => new Set());
  const uncertainPreviewsRef = useRef(new Map<string, ProposalAppliedTarget>());
  const reviewAbortRef = useRef<AbortController | null>(null);
  const decisionBusyRef = useRef(false);
  const reviewSeqRef = useRef(0);
  const toggleRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const statusRefs = useRef(new Map<string, HTMLElement | null>());
  const registerStepToggle = (key: string, el: HTMLButtonElement | null) => {
    if (el) stepToggleRefs.current.set(key, el);
    else stepToggleRefs.current.delete(key);
  };
  const chatCtx = sessions.getContext();
  const chatSel = sessions.getSelection();
  const navigationMismatch =
    sessions.detailLoading || sessions.isNavigationDivergent() || chatSel.sid !== activeSessionId;
  const sessionReady = Boolean(
    activeSessionId &&
      chatCtx.key &&
      chatCtx.userId &&
      chatCtx.workspaceId &&
      chatCtx.active?.id === activeSessionId &&
      !activePending &&
      !navigationMismatch,
  );

  function clearProposalReview() {
    reviewSeqRef.current++;
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
    decisionBusyRef.current = false;
    setReview(null);
  }
  function markProposalUncertain(key: string, target?: ProposalAppliedTarget | null) {
    if (target) {
      uncertainPreviewsRef.current.set(key, {
        kind: target.kind,
        target_id: target.target_id,
        collection: target.collection ? { id: target.collection.id, name: "" } : null,
      });
    }
    setUncertainKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }
  function markProposalUnavailable(key: string) {
    setUnavailableKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }
  function settleProposalUncertain(key: string) {
    uncertainPreviewsRef.current.delete(key);
    setUncertainKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setUnavailableKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }
  function collapseProposalReview(key: string) {
    const cur = reviewRef.current;
    if (!cur || cur.key !== key) return;
    if (cur.busy || cur.checking || decisionBusyRef.current) {
      setReview((prev) => (prev && prev.key === key ? { ...prev, collapsed: true } : prev));
      return;
    }
    clearProposalReview();
  }
  function captureProposalGuard(sid: string): ProposalGuard | null {
    const ctx = sessions.getContext();
    const sel = sessions.getSelection();
    if (!ctx.key || !ctx.userId || !ctx.workspaceId || !ctx.active || ctx.active.id !== sid)
      return null;
    if (sel.sid !== sid) return null;
    if (sessions.pendingDescriptorFor(sid)) return null;
    return {
      key: ctx.key,
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      epoch: ctx.epoch,
      sid,
      selSeq: sel.seq,
      selSid: sel.sid,
    };
  }
  function proposalGuardCurrent(guard: ProposalGuard): boolean {
    const ctx = sessions.getContext();
    const sel = sessions.getSelection();
    return (
      ctx.key === guard.key &&
      ctx.userId === guard.userId &&
      ctx.workspaceId === guard.workspaceId &&
      ctx.epoch === guard.epoch &&
      ctx.active?.id === guard.sid &&
      sel.seq === guard.selSeq &&
      sel.sid === guard.selSid &&
      sel.sid === guard.sid &&
      !sessions.isNavigationDivergent() &&
      !sessions.pendingDescriptorFor(guard.sid)
    );
  }
  function updateProposalMessage(ref: ProposalRef) {
    setMessages((prev) =>
      prev.map((m) => {
        const existing = m.response?.proposal;
        if (m.role !== "assistant" || !existing || !m.response) return m;
        if (m.turnId !== ref.turn_id || existing.proposal_id !== ref.proposal_id) return m;
        return { ...m, response: { ...m.response, proposal: ref } };
      }),
    );
  }
  function focusProposalStatus(key: string) {
    requestAnimationFrame(() => statusRefs.current.get(key)?.focus());
  }
  function proposalErrorText(key: string): string {
    if (key === "stale") return t("agent.stale");
    if (key === "role") return t("agent.proposalRoleDenied");
    if (key === "dirty") return t("agent.proposalDirtyGuard");
    if (key === "notReady") return t("agent.proposalNotReady");
    if (key === "collaboration") return t("agent.proposalCollaboration");
    if (key === "invalidAncestry") return t("agent.proposalInvalidAncestry");
    if (key === "lostResponse") return t("agent.proposalLostResponse");
    if (key === "reloadGuidance") return t("agent.proposalReloadGuidance");
    return t("agent.proposalUnavailable");
  }
  function proposalDirtyBlocked(preview: ProposalPreview): boolean {
    if (!note?.id || note.id !== preview.target_id) return false;
    if (!["update_page", "move_page", "trash_page"].includes(preview.kind)) return false;
    return dirty || saving || conflict;
  }
  function proposalFlushBlocked(preview: ProposalPreview): boolean {
    if (!note?.id || note.id !== preview.target_id) return false;
    if (!["update_page", "move_page", "trash_page"].includes(preview.kind)) return false;
    if (dirty || saving || conflict) return true;
    let flushed = raw;
    try {
      flushed = window.wikiFlushBlock?.() ?? raw;
    } catch {
      return true;
    }
    return flushed !== raw;
  }
  function statusOfError(err: unknown): { status: number; message: string } {
    const status =
      err && typeof err === "object" && "status" in err
        ? Number((err as { status?: unknown }).status) || 0
        : 0;
    return { status, message: err instanceof Error ? err.message : "" };
  }
  async function toggleProposal(proposal: ProposalRef, sid: string) {
    const key = `${sid}:${proposal.turn_id}:${proposal.proposal_id}`;
    if (reviewRef.current?.key === key) {
      const cur = reviewRef.current;
      if (cur.busy || cur.checking || decisionBusyRef.current) {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, collapsed: !prev.collapsed } : prev,
        );
        return;
      }
      if (uncertainKeys.has(key)) {
        const guard = captureProposalGuard(sid);
        if (!guard) {
          clearProposalReview();
          return;
        }
        await checkProposalStatus(cur, guard, reviewSeqRef.current, key, null);
        return;
      }
      if (cur.collapsed) {
        setReview((prev) => (prev && prev.key === key ? { ...prev, collapsed: false } : prev));
        return;
      }
      clearProposalReview();
      return;
    }
    if (decisionBusyRef.current || reviewRef.current?.busy || reviewRef.current?.checking) return;
    if (uncertainKeys.has(key)) {
      const guard = captureProposalGuard(sid);
      if (!guard) return;
      clearProposalReview();
      const seq = ++reviewSeqRef.current;
      const base: ProposalReviewState = {
        key,
        sid,
        turnId: proposal.turn_id,
        proposalId: proposal.proposal_id,
        loading: false,
        busy: "",
        checking: false,
        collapsed: false,
        preview: null,
        reviewToken: "",
        expiresAt: proposal.expires_at,
        errorKey: "",
      };
      setReview(base);
      await checkProposalStatus(base, guard, seq, key, null);
      return;
    }
    const guard = captureProposalGuard(sid);
    if (!guard) return;
    clearProposalReview();
    const seq = ++reviewSeqRef.current;
    const ctrl = new AbortController();
    reviewAbortRef.current = ctrl;
    const base: ProposalReviewState = {
      key,
      sid,
      turnId: proposal.turn_id,
      proposalId: proposal.proposal_id,
      loading: true,
      busy: "",
      checking: false,
      collapsed: false,
      preview: null,
      reviewToken: "",
      expiresAt: proposal.expires_at,
      errorKey: "",
    };
    setReview(base);
    const url = `/agent/sessions/${encodeURIComponent(sid)}/proposals/${encodeURIComponent(proposal.proposal_id)}`;
    try {
      const detail = await api<ProposalDetail>(url, { signal: ctrl.signal });
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard))
        return;
      if (
        !detail ||
        typeof detail !== "object" ||
        detail.proposal_id !== proposal.proposal_id ||
        detail.turn_id !== proposal.turn_id
      ) {
        setReview({ ...base, loading: false, errorKey: "unavailable" });
        return;
      }
      const ref: ProposalRef = {
        proposal_id: detail.proposal_id,
        turn_id: detail.turn_id,
        status: detail.status,
        expires_at: detail.expires_at,
      };
      if (detail.status !== "pending") {
        updateProposalMessage(ref);
        settleProposalUncertain(key);
        setReview((prev) => (prev && prev.key === key ? null : prev));
        focusProposalStatus(key);
        return;
      }
      const preview = detail.preview;
      const token = typeof detail.review_token === "string" ? detail.review_token : "";
      if (
        !preview ||
        typeof preview !== "object" ||
        !PROPOSAL_KINDS.has(preview.kind) ||
        !preview.workspace ||
        typeof preview.workspace.id !== "string" ||
        typeof preview.workspace.name !== "string" ||
        typeof preview.target_id !== "string" ||
        !Array.isArray(preview.warnings) ||
        !token
      ) {
        setReview({ ...base, loading: false, errorKey: "unavailable" });
        return;
      }
      if (
        Number.isFinite(Date.parse(detail.expires_at)) &&
        Date.parse(detail.expires_at) <= Date.now()
      ) {
        updateProposalMessage({ ...ref, status: "expired" });
        setReview((prev) => (prev && prev.key === key ? null : prev));
        focusProposalStatus(key);
        return;
      }
      updateProposalMessage(ref);
      setReview({
        ...base,
        loading: false,
        preview,
        reviewToken: token,
        expiresAt: detail.expires_at,
      });
    } catch (err) {
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard))
        return;
      const { status, message } = statusOfError(err);
      if (status === 401) {
        setReview((prev) => (prev && prev.key === key ? null : prev));
        return;
      }
      if (status === 410 || message === "proposal_expired") {
        updateProposalMessage({ ...proposal, status: "expired" });
        settleProposalUncertain(key);
        setReview((prev) => (prev && prev.key === key ? null : prev));
        focusProposalStatus(key);
        return;
      }
      let errorKey = "unavailable";
      if (status === 403) errorKey = "role";
      else if (status === 409 && message === "proposal_stale") errorKey = "stale";
      else if (status === 409 && message === "proposal_not_projected") errorKey = "notReady";
      else if (status === 409 && message === "collaboration_required") errorKey = "collaboration";
      else if (status === 409 && message === "invalid_ancestry") errorKey = "invalidAncestry";
      setReview((prev) =>
        prev && prev.key === key ? { ...base, loading: false, errorKey } : prev,
      );
    } finally {
      if (reviewAbortRef.current === ctrl) reviewAbortRef.current = null;
    }
  }
  async function checkProposalStatus(
    statusRef: { sid: string; proposalId: string; turnId: string; expiresAt: string },
    guard: ProposalGuard,
    seq: number,
    key: string,
    target: ProposalAppliedTarget | null,
  ) {
    if (seq !== reviewSeqRef.current || !proposalGuardCurrent(guard)) return;
    markProposalUncertain(key, target);
    setReview((prev) =>
      prev && prev.key === key
        ? {
            ...prev,
            busy: "",
            checking: true,
            collapsed: false,
            preview: null,
            reviewToken: "",
            errorKey: "",
          }
        : prev,
    );
    const ctrl = new AbortController();
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = ctrl;
    const url = `/agent/sessions/${encodeURIComponent(statusRef.sid)}/proposals/${encodeURIComponent(statusRef.proposalId)}`;
    try {
      const detail = await api<ProposalDetail>(url, { signal: ctrl.signal });
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard))
        return;
      if (
        !detail ||
        typeof detail !== "object" ||
        detail.proposal_id !== statusRef.proposalId ||
        detail.turn_id !== statusRef.turnId
      ) {
        setReview((prev) =>
          prev && prev.key === key
            ? { ...prev, checking: false, collapsed: false, errorKey: "unavailable" }
            : prev,
        );
        return;
      }
      const ref: ProposalRef = {
        proposal_id: detail.proposal_id,
        turn_id: detail.turn_id,
        status: detail.status,
        expires_at: detail.expires_at,
      };
      if (detail.status !== "pending") {
        const refreshPreview = uncertainPreviewsRef.current.get(key);
        updateProposalMessage(ref);
        settleProposalUncertain(key);
        setReview((prev) => (prev && prev.key === key ? null : prev));
        if (detail.status === "approved" && refreshPreview) {
          onActionApplied?.(refreshPreview);
        }
        focusProposalStatus(key);
        return;
      }
      updateProposalMessage(ref);
      setReview((prev) =>
        prev && prev.key === key
          ? {
              ...prev,
              checking: false,
              collapsed: false,
              preview: null,
              reviewToken: "",
              expiresAt: detail.expires_at,
              errorKey: "lostResponse",
            }
          : prev,
      );
    } catch (err) {
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard))
        return;
      const { status, message } = statusOfError(err);
      if (status === 410 || message === "proposal_expired") {
        updateProposalMessage({
          proposal_id: statusRef.proposalId,
          turn_id: statusRef.turnId,
          status: "expired",
          expires_at: statusRef.expiresAt,
        });
        settleProposalUncertain(key);
        setReview((prev) => (prev && prev.key === key ? null : prev));
        focusProposalStatus(key);
        return;
      }
      let errorKey = "reloadGuidance";
      if (status === 404) {
        markProposalUnavailable(key);
        errorKey = "unavailable";
      } else if (status === 403) errorKey = "role";
      else if (status === 409 && message === "proposal_stale") errorKey = "stale";
      setReview((prev) =>
        prev && prev.key === key ? { ...prev, checking: false, collapsed: false, errorKey } : prev,
      );
    } finally {
      if (reviewAbortRef.current === ctrl) reviewAbortRef.current = null;
    }
  }
  async function decideProposal(decision: "approve" | "reject") {
    const cur = reviewRef.current;
    if (
      !cur ||
      cur.loading ||
      cur.checking ||
      cur.busy ||
      uncertainKeys.has(cur.key) ||
      decisionBusyRef.current
    )
      return;
    if (!canEdit) {
      setReview({ ...cur, preview: null, reviewToken: "", errorKey: "role" });
      return;
    }
    if (decision === "approve") {
      if (!cur.preview || !cur.reviewToken) return;
      if (proposalDirtyBlocked(cur.preview) || proposalFlushBlocked(cur.preview)) {
        setReview({ ...cur, errorKey: "dirty" });
        return;
      }
    }
    const guard = captureProposalGuard(cur.sid);
    if (!guard) {
      clearProposalReview();
      return;
    }
    decisionBusyRef.current = true;
    const seq = reviewSeqRef.current;
    const statusRef = {
      sid: cur.sid,
      proposalId: cur.proposalId,
      turnId: cur.turnId,
      expiresAt: cur.expiresAt,
    };
    const appliedTarget: ProposalAppliedTarget | null = cur.preview
      ? {
          kind: cur.preview.kind,
          target_id: cur.preview.target_id,
          collection: cur.preview.collection ? { id: cur.preview.collection.id, name: "" } : null,
        }
      : null;
    const token = cur.reviewToken;
    const key = cur.key;
    reviewAbortRef.current?.abort();
    const ctrl = new AbortController();
    reviewAbortRef.current = ctrl;
    setReview((prev) =>
      prev && prev.key === key
        ? { ...prev, busy: decision, preview: null, reviewToken: "", errorKey: "" }
        : prev,
    );
    const body =
      decision === "approve"
        ? { decision: "approve", turn_id: cur.turnId, review_token: token }
        : { decision: "reject", turn_id: cur.turnId };
    const url = `/agent/sessions/${encodeURIComponent(cur.sid)}/proposals/${encodeURIComponent(cur.proposalId)}`;
    try {
      const res = await api<ProposalRef>(url, { method: "POST", body, signal: ctrl.signal });
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard)) {
        if (seq === reviewSeqRef.current) {
          decisionBusyRef.current = false;
          reviewAbortRef.current = null;
        }
        return;
      }
      decisionBusyRef.current = false;
      reviewAbortRef.current = null;
      const ref: ProposalRef | null =
        res &&
        typeof res === "object" &&
        res.proposal_id === cur.proposalId &&
        res.turn_id === cur.turnId &&
        typeof res.status === "string"
          ? {
              proposal_id: res.proposal_id,
              turn_id: res.turn_id,
              status: res.status,
              expires_at: res.expires_at,
            }
          : null;
      if (ref) {
        updateProposalMessage(ref);
        if (ref.status !== "pending") settleProposalUncertain(key);
      }
      setReview((prev) => (prev && prev.key === key ? null : prev));
      if (decision === "approve" && ref?.status === "approved" && appliedTarget) {
        onActionApplied?.(appliedTarget);
      }
      focusProposalStatus(key);
    } catch (err) {
      if (seq !== reviewSeqRef.current || ctrl.signal.aborted || !proposalGuardCurrent(guard)) {
        if (seq === reviewSeqRef.current) {
          decisionBusyRef.current = false;
          reviewAbortRef.current = null;
        }
        return;
      }
      const { status, message } = statusOfError(err);
      decisionBusyRef.current = false;
      reviewAbortRef.current = null;
      if (status === 401) {
        setReview((prev) => (prev && prev.key === key ? null : prev));
        return;
      }
      if (status === 410 || message === "proposal_expired") {
        updateProposalMessage({
          proposal_id: statusRef.proposalId,
          turn_id: statusRef.turnId,
          status: "expired",
          expires_at: statusRef.expiresAt,
        });
        settleProposalUncertain(key);
        setReview((prev) => (prev && prev.key === key ? null : prev));
        focusProposalStatus(key);
        return;
      }
      if (status === 409 && message === "proposal_already_decided") {
        await checkProposalStatus(statusRef, guard, seq, key, appliedTarget);
        return;
      }
      if (status === 409 && message === "proposal_stale") {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, busy: "", errorKey: "stale" } : prev,
        );
        return;
      }
      if (status === 403) {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, busy: "", errorKey: "role" } : prev,
        );
        return;
      }
      if (status === 409 && message === "proposal_not_projected") {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, busy: "", errorKey: "notReady" } : prev,
        );
        return;
      }
      if (status === 409 && message === "collaboration_required") {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, busy: "", errorKey: "collaboration" } : prev,
        );
        return;
      }
      if (status === 409 && message === "invalid_ancestry") {
        setReview((prev) =>
          prev && prev.key === key ? { ...prev, busy: "", errorKey: "invalidAncestry" } : prev,
        );
        return;
      }
      if (status === 0 || status === 502 || status === 503 || status === 504) {
        await checkProposalStatus(statusRef, guard, seq, key, appliedTarget);
        return;
      }
      setReview((prev) =>
        prev && prev.key === key ? { ...prev, busy: "", errorKey: "unavailable" } : prev,
      );
    }
  }

  useEffect(() => {
    reviewSeqRef.current++;
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
    decisionBusyRef.current = false;
    setReview(null);
  }, [
    chatCtx.key,
    chatCtx.userId,
    chatCtx.workspaceId,
    chatCtx.epoch,
    chatCtx.active?.id,
    chatSel.seq,
    chatSel.sid,
    sessions.detailLoading,
    sessions.loadedMessages?.seq,
    activePending?.id,
    canEdit,
    settingsVersion,
    conflict,
  ]);

  useEffect(() => {
    uncertainPreviewsRef.current.clear();
    setUncertainKeys(new Set());
    setUnavailableKeys(new Set());
  }, [
    chatCtx.key,
    chatCtx.userId,
    chatCtx.workspaceId,
    chatCtx.epoch,
    chatCtx.active?.id,
    chatSel.sid,
  ]);

  useEffect(() => {
    if (!review) return;
    const expires = Date.parse(review.expiresAt);
    if (!Number.isFinite(expires)) return;
    const key = review.key;
    const turnId = review.turnId;
    const proposalId = review.proposalId;
    const expire = () => {
      const current = reviewRef.current;
      if (!current || current.key !== key) return;
      if (current.busy || current.checking || uncertainKeysRef.current.has(key)) return;
      reviewSeqRef.current++;
      reviewAbortRef.current?.abort();
      reviewAbortRef.current = null;
      decisionBusyRef.current = false;
      setMessages((prev) =>
        prev.map((m) => {
          const existing = m.response?.proposal;
          if (m.role !== "assistant" || !existing || !m.response) return m;
          if (m.turnId !== turnId || existing.proposal_id !== proposalId) return m;
          return {
            ...m,
            response: {
              ...m.response,
              proposal: { ...existing, status: "expired" as ProposalStatus },
            },
          };
        }),
      );
      setReview((prev) => (prev && prev.key === key ? null : prev));
    };
    const delay = expires - Date.now();
    if (delay <= 0) {
      expire();
      return;
    }
    const timer = window.setTimeout(expire, Math.min(delay, 2147483647));
    return () => window.clearTimeout(timer);
  }, [review, setMessages]);

  useEffect(() => {
    const loaded = sessions.loadedMessages;
    if (!loaded || loaded.seq === appliedDetailSeqRef.current) return;
    appliedDetailSeqRef.current = loaded.seq;
    const seen = new Set<string>();
    const mapped: AgentMessage[] = [];
    for (const m of loaded.items) {
      const dedupeKey = `${m.turn_id || m.id}:${m.role}`;
      if (m.turn_id && seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const timeLabel = m.created_at
        ? new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "";
      if (m.role === "user") {
        mapped.push({
          id: m.id,
          turnId: m.turn_id,
          role: "user",
          prompt: m.unavailable ? t("agent.sessionExpired") : m.content,
          createdAt: timeLabel,
        });
        continue;
      }
      if (m.unavailable) {
        mapped.push({
          id: m.id,
          turnId: m.turn_id,
          role: "assistant",
          error: m.content,
          createdAt: timeLabel,
        });
        continue;
      }
      mapped.push({
        id: m.id,
        turnId: m.turn_id,
        role: "assistant",
        createdAt: timeLabel,
        response: {
          mode: m.response?.mode || "local_rag",
          source_truncated: Boolean(m.response?.source_truncated),
          replace_allowed: false,
          action: m.response?.action || "ask",
          steps: m.response?.steps || [],
          answer: m.content,
          insertable_markdown: m.content,
          suggested_title: "",
          citations: m.response?.citations || [],
          suggested_links: [],
          tasks: [],
          ...(m.proposal ? { proposal: m.proposal } : {}),
        },
      });
    }
    setMessages(mapped);
    setExpandedSteps(new Set());
  }, [sessions.loadedMessages, setMessages, setExpandedSteps, t]);

  const sessionErrorText = (code: string) => {
    if (code === "expired") return t("agent.sessionExpired");
    if (code === "busy") return t("agent.sessionBusy");
    if (code === "stale") return t("agent.sessionStale");
    if (code === "limit") return t("agent.sessionLimit");
    return code ? t("agent.sessionsUnavailable") : "";
  };
  const savedProviderId = agentCfg?.enabled ? (agentCfg.provider_id ?? "") : "";
  const savedModel = agentCfg?.enabled && agentCfg.model ? agentCfg.model : "";
  const savedEffort: ReasoningEffort | null = savedModel
    ? (agentCfg?.reasoning_effort ?? null)
    : null;
  const providerReady = Boolean(agentCfg?.enabled && agentCfg.config_id && savedProviderId);
  const [groups, setGroups] = useState<AgentModelList["groups"] | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState("");
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | "" | null>(null);
  const modelsKeyRef = useRef("");
  const modelsAbort = useRef<AbortController | null>(null);
  const modelsInFlightRef = useRef(false);
  const pendingModelsKeyRef = useRef<string | null>(null);
  const settingsReloadRef = useRef(false);
  const mismatchReloadKeyRef = useRef("");
  const selectionAbort = useRef<AbortController | null>(null);
  const selectionSeq = useRef(0);
  const settingsRefreshSeq = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const cfgRef = useRef<AgentSettings | null>(agentCfg);
  cfgRef.current = agentCfg;

  const modelKeyErrorText = (err: unknown) =>
    err instanceof Error && err.message === "agent_encryption_key_unavailable"
      ? t("agent.serverKeyUnavailable")
      : err instanceof Error && err.message === "agent_credential_unreadable"
        ? t("agent.credentialUnreadable")
        : "";
  const providerDisplayName = (provider: { kind?: AgentProviderKind; name: string }) =>
    provider.kind === "codex" ? t("agent.codexProvider") : provider.name;
  const providerLabelFor = (providerId: string) => {
    const known = (agentCfg?.providers || []).find((p) => p.provider_id === providerId);
    if (known) return providerDisplayName(known);
    const group = (groups || []).find((g) => g.provider_id === providerId);
    if (group) return group.name === "ChatGPT" ? t("agent.codexProvider") : group.name;
    return t("agent.compatible");
  };
  const modelsKeyFor = (cfg: AgentSettings | null) => {
    if (!cfg?.enabled) return "";
    const pairs = (cfg.providers || [])
      .map((p) => `${p.provider_id}:${p.provider_rev}`)
      .sort()
      .join(",");
    return `${settingsVersion}:${cfg.config_id ?? ""}:${cfg.provider_id ?? ""}:${cfg.model ?? ""}:${pairs}`;
  };
  const savedProvider =
    (agentCfg?.providers || []).find((p) => p.provider_id === savedProviderId) ?? null;
  const activeGroup = savedProviderId
    ? ((groups || []).find((g) => g.provider_id === savedProviderId) ?? null)
    : null;
  const activeGroupError = activeGroup?.error ?? "";
  const activeItem = savedModel
    ? (activeGroup?.items.find((it) => it.id === savedModel) ?? null)
    : null;
  const formatItemLabel = (group: AgentModelList["groups"][number], item: AgentModelItem) => {
    const count = group.items.filter((it) => it.label === item.label).length;
    return count > 1 ? `${item.label} (${item.id})` : item.label;
  };
  const effortLabel = (eff: ReasoningEffort) => t(`agent.effort_${eff}`);
  const selectedProviderLabel = savedModel
    ? savedProvider
      ? providerDisplayName(savedProvider)
      : providerLabelFor(savedProviderId)
    : "";
  const modelBaseLabel = !savedModel
    ? t("agent.noModel")
    : activeItem && activeGroup
      ? formatItemLabel(activeGroup, activeItem)
      : savedModel;
  const comboLabel = savedModel ? `${selectedProviderLabel} · ${modelBaseLabel}` : modelBaseLabel;
  const visibleEffortLabel =
    savedModel && savedEffort && (!activeItem || activeItem.efforts.includes(savedEffort))
      ? effortLabel(savedEffort)
      : "";
  const model = visibleEffortLabel ? `${comboLabel} ${visibleEffortLabel}` : comboLabel;
  const modelValue =
    savedModel && savedProviderId ? JSON.stringify([savedProviderId, savedModel]) : "";
  const normalizedQuery = modelQuery.trim().toLowerCase();
  const groupRows = (groups || [])
    .map((group) => {
      const label = providerLabelFor(group.provider_id);
      const providerHit =
        !normalizedQuery ||
        label.toLowerCase().includes(normalizedQuery) ||
        group.name.toLowerCase().includes(normalizedQuery) ||
        group.provider_id.toLowerCase().includes(normalizedQuery);
      const visibleItems =
        !normalizedQuery || providerHit
          ? group.items
          : group.items.filter(
              (item) =>
                item.label.toLowerCase().includes(normalizedQuery) ||
                item.id.toLowerCase().includes(normalizedQuery),
            );
      return { group, label, providerHit, items: visibleItems };
    })
    .filter((row) => !normalizedQuery || row.items.length > 0 || row.providerHit);
  const totalModels = (groups || []).reduce((sum, g) => sum + g.items.length, 0);
  const matchCount = groupRows.reduce((sum, row) => sum + row.items.length, 0);
  const groupErrorText = (code: string) => {
    if (code === "agent_encryption_key_unavailable") return t("agent.serverKeyUnavailable");
    if (code === "agent_credential_unreadable") return t("agent.credentialUnreadable");
    const reasons: Record<string, string> = {
      bridge: t("agent.bridgeOffline"),
      login: t("agent.codexLogin"),
      auth: t("agent.testAuth"),
      quota: t("agent.testQuota"),
      unavailable: t("agent.unavailable"),
      timeout: t("agent.testTimeout"),
      network: t("agent.testNetwork"),
      provider: t("agent.discoveryFailed"),
      model: t("agent.noModels"),
      format: t("agent.testMismatch"),
      endpoint: t("agent.testNetwork"),
      ineligible: t("agent.ineligible"),
      incomplete: t("agent.incomplete"),
      request: t("agent.testModel"),
      effort: t("agent.effortUnavailable"),
    };
    return reasons[code] || t("agent.discoveryFailed");
  };
  const effortStops: (ReasoningEffort | null)[] =
    activeItem && activeItem.efforts.length > 0 ? [null, ...activeItem.efforts] : [];
  const effortDataLoaded = Boolean(
    providerReady && !modelsLoading && !modelsError && groups !== null,
  );
  const effortStale = Boolean(
    effortDataLoaded &&
      savedModel &&
      savedEffort &&
      activeItem &&
      !activeItem.efforts.includes(savedEffort),
  );
  const showEffortSlider = effortStops.length > 0 && !effortStale;
  const effortHint = !providerReady
    ? ""
    : modelsLoading
      ? t("agent.effortLoading")
      : modelsError
        ? t("agent.effortDiscoveryFailed")
        : activeGroupError
          ? groupErrorText(activeGroupError)
          : !savedModel
            ? t("agent.effortNoModel")
            : groups === null
              ? t("agent.effortLoading")
              : !activeItem
                ? t("agent.effortModelMissing")
                : activeItem.efforts.length === 0
                  ? t("agent.effortUnavailable")
                  : "";
  const committedEffort =
    savedEffort && activeItem?.efforts.includes(savedEffort) ? savedEffort : null;
  const displayedEffort: ReasoningEffort | null =
    previewEffort === null ? committedEffort : previewEffort === "" ? null : previewEffort;
  const activeStopIdx = Math.max(0, effortStops.indexOf(displayedEffort));
  const displayedEffortText = displayedEffort ? effortLabel(displayedEffort) : t("agent.automatic");
  const changesLocked = running || selectionBusy || recoveringPending || Boolean(activePending);
  const conflictDetailText = (detail: string) => {
    if (
      detail === "agent_settings_changed" ||
      detail.includes("Agent settings changed") ||
      detail.includes("Settings changed")
    )
      return t("agent.settingsChanged");
    if (detail.includes("Selected model is unavailable") || detail === "agent_model_unavailable")
      return t("agent.selectedModelUnavailable");
    if (
      detail.includes("Selected reasoning effort is unavailable") ||
      detail === "agent_effort_unavailable"
    )
      return t("agent.selectedEffortUnavailable");
    if (detail === "Select a model first" || detail === "agent_model_required")
      return t("agent.chooseModelRequired");
    if (detail.includes("Source access changed")) return t("agent.sourceAccessChanged");
    if (detail.includes("Source access revoked")) return t("agent.sourceAccessRevoked");
    return "";
  };
  const isModelConfigConflict = (detail: string) =>
    detail === "agent_settings_changed" ||
    detail.includes("Agent settings changed") ||
    detail.includes("Settings changed") ||
    detail.includes("Selected model is unavailable") ||
    detail === "agent_model_unavailable" ||
    detail.includes("Selected reasoning effort is unavailable") ||
    detail === "agent_effort_unavailable" ||
    detail === "Select a model first" ||
    detail === "agent_model_required";
  const clearOptimisticPending = (sid: string, turnId: string) => {
    sessions.clearPending(sid, turnId);
    if (pendingTurnRef.current?.id === turnId) pendingTurnRef.current = null;
  };

  function refreshSettingsForConflict(guardKey?: string, guardEpoch?: number) {
    const seq = ++settingsRefreshSeq.current;
    const ctxNow = sessions.getContext();
    const key = guardKey ?? ctxNow.key;
    const epoch = guardEpoch ?? ctxNow.epoch;
    void api<AgentSettings>("/agent/settings")
      .then((fresh) => {
        if (seq !== settingsRefreshSeq.current) return;
        const ctx = sessions.getContext();
        if (ctx.key !== key || ctx.epoch !== epoch) return;
        cfgRef.current = fresh;
        setAgentCfg(fresh);
        modelsKeyRef.current = "";
        mismatchReloadKeyRef.current = "";
        if (fresh.enabled) {
          loadModelsFor(modelsKeyFor(fresh), true);
        } else {
          setGroups(null);
          setModelsError("");
        }
      })
      .catch(() => {});
  }

  async function reloadSettingsOnce() {
    if (settingsReloadRef.current) return;
    settingsReloadRef.current = true;
    try {
      const fresh = await api<AgentSettings>("/agent/settings");
      cfgRef.current = fresh;
      setAgentCfg(fresh);
      if (fresh.enabled) {
        loadModelsFor(modelsKeyFor(fresh), true);
      } else {
        setGroups(null);
        setModelsError("");
      }
    } catch {
      setModelsError("discovery");
    } finally {
      settingsReloadRef.current = false;
    }
  }

  function loadModelsFor(key: string, force = false) {
    if (!key) return;
    if (modelsInFlightRef.current) {
      pendingModelsKeyRef.current = key;
      return;
    }
    if (!force && modelsKeyRef.current === key) return;
    if (modelsKeyFor(cfgRef.current) !== key) return;
    modelsInFlightRef.current = true;
    modelsKeyRef.current = key;
    pendingModelsKeyRef.current = null;
    const ctrl = new AbortController();
    modelsAbort.current = ctrl;
    setModelsLoading(true);
    setModelsError("");
    void api<AgentModelList>("/agent/models", { signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted) return;
        const snap = cfgRef.current;
        if (modelsKeyFor(snap) !== key) return;
        const providers = snap?.providers || [];
        const providerMap = new Map(providers.map((p) => [p.provider_id, p]));
        const nextGroups = Array.isArray(next?.groups) ? next.groups : [];
        const mismatch =
          (next?.config_id ?? null) !== (snap?.config_id ?? null) ||
          nextGroups.length !== providers.length ||
          nextGroups.some((g) => {
            const p = providerMap.get(g.provider_id);
            return !p || p.provider_rev !== g.provider_rev || p.name !== g.name;
          });
        if (mismatch) {
          setGroups(null);
          modelsKeyRef.current = "";
          if (mismatchReloadKeyRef.current !== key) {
            mismatchReloadKeyRef.current = key;
            void reloadSettingsOnce();
          } else {
            setModelsError("discovery");
          }
          return;
        }
        setGroups(nextGroups);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (modelsKeyFor(cfgRef.current) !== key) return;
        modelsKeyRef.current = "";
        setGroups(null);
        if (err instanceof Error && err.message === "agent_encryption_key_unavailable") {
          setModelsError("agent_encryption_key_unavailable");
        } else if (err instanceof Error && err.message === "agent_credential_unreadable") {
          setModelsError("agent_credential_unreadable");
        } else if (
          err &&
          typeof err === "object" &&
          "status" in err &&
          (err as { status?: number }).status === 429
        ) {
          setModelsError("busy");
        } else {
          setModelsError("discovery");
        }
      })
      .finally(() => {
        modelsInFlightRef.current = false;
        if (modelsAbort.current === ctrl) modelsAbort.current = null;
        setModelsLoading(false);
        const pending = pendingModelsKeyRef.current;
        pendingModelsKeyRef.current = null;
        if (pending && pending !== key && pending === modelsKeyFor(cfgRef.current)) {
          loadModelsFor(pending, true);
        }
      });
  }

  function loadModels(force = false) {
    const key = modelsKeyFor(cfgRef.current);
    if (!key) return;
    loadModelsFor(key, force);
  }

  async function saveSelection(
    providerId: string,
    nextModel: string,
    nextEffort: ReasoningEffort | null,
  ) {
    const cfgNow = cfgRef.current;
    if (!cfgNow?.config_id || selectionBusy || !providerId) return;
    const provider = (cfgNow.providers || []).find((p) => p.provider_id === providerId);
    if (!provider) {
      setSelectionError(t("agent.settingsChanged"));
      void reloadSettingsOnce();
      return;
    }
    if (!nextModel && (cfgNow.provider_id !== providerId || nextEffort !== null)) return;
    const seq = ++selectionSeq.current;
    selectionAbort.current?.abort();
    const ctrl = new AbortController();
    selectionAbort.current = ctrl;
    setSelectionBusy(true);
    setSelectionError("");
    try {
      const updated = await api<AgentSettings>("/agent/selection", {
        method: "PUT",
        signal: ctrl.signal,
        body: {
          expected_config_id: cfgNow.config_id,
          provider_id: providerId,
          expected_provider_rev: provider.provider_rev,
          model: nextModel,
          reasoning_effort: nextEffort,
        },
      });
      if (ctrl.signal.aborted || seq !== selectionSeq.current) return;
      settingsRefreshSeq.current++;
      cfgRef.current = updated;
      setAgentCfg(updated);
      setModelChoice(null);
    } catch (err) {
      if (ctrl.signal.aborted || seq !== selectionSeq.current) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      const keyText = modelKeyErrorText(err);
      const detail = err instanceof Error ? err.message : "";
      setSelectionError(
        keyText ||
          (status === 409 ? conflictDetailText(detail) : "") ||
          (detail === "agent_settings_changed" ? t("agent.settingsChanged") : "") ||
          t("agent.selectionFailed"),
      );
      if (status === 409) refreshSettingsForConflict();
    } finally {
      if (seq === selectionSeq.current) {
        selectionAbort.current = null;
        setSelectionBusy(false);
      }
    }
  }

  function chooseModel(value: string) {
    if (!value || selectionBusy) return;
    let providerId = "";
    let modelId = "";
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        providerId = String(parsed[0] || "");
        modelId = String(parsed[1] || "");
      }
    } catch {
      return;
    }
    if (!providerId || !modelId) return;
    if (providerId === savedProviderId && modelId === savedModel) return;
    setPreviewEffort(null);
    void saveSelection(providerId, modelId, null);
  }

  function chooseEffort(value: string) {
    if (!savedModel || !savedProviderId) return;
    const nextEffort = (value || null) as ReasoningEffort | null;
    setPreviewEffort(null);
    if (nextEffort === savedEffort) return;
    void saveSelection(savedProviderId, savedModel, nextEffort);
  }

  function commitSliderIndex(index: number) {
    if (effortStops.length === 0 || effortStale) return;
    const clamped = Math.max(0, Math.min(effortStops.length - 1, index));
    const nextEffort = effortStops[clamped] ?? null;
    chooseEffort(nextEffort ?? "");
  }

  useEffect(() => {
    let active = true;
    settingsRefreshSeq.current++;
    selectionAbort.current?.abort();
    selectionAbort.current = null;
    selectionSeq.current++;
    setSelectionBusy(false);
    setSelectionError("");
    setGroups(null);
    setModelsError("");
    setPreviewEffort(null);
    modelsKeyRef.current = "";
    mismatchReloadKeyRef.current = "";
    pendingModelsKeyRef.current = null;
    if (!modelsInFlightRef.current) setModelsLoading(false);
    if (settingsVersion !== settingsSeenRef.current) {
      settingsSeenRef.current = settingsVersion;
      setModelChoice(null);
    }
    void api<AgentSettings>("/agent/settings")
      .then((next) => {
        if (!active) return;
        cfgRef.current = next;
        setAgentCfg(next);
        if (next.enabled) {
          void loadModelsFor(modelsKeyFor(next), true);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      settingsRefreshSeq.current++;
    };
  }, [settingsVersion]);

  useEffect(
    () => () => {
      modelsAbort.current?.abort();
      selectionAbort.current?.abort();
      modelsInFlightRef.current = false;
      pendingModelsKeyRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !followingBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, running, full, liveRun?.stage, liveRun?.rows.length]);

  useEffect(() => {
    const owner = liveOwnerRef.current;
    if (!owner) return;
    if (pending.current !== owner.controller || owner.controller.signal.aborted) return;
    const valid = sessions.isCurrentTurn(
      owner.key,
      owner.epoch,
      owner.sid,
      owner.rev,
      owner.selectionSeq,
      owner.turnId,
    );
    if (!valid) {
      clearLiveRun(owner.generation);
      owner.controller.abort();
    }
  }, [
    chatCtx.key,
    chatCtx.epoch,
    chatCtx.active?.id,
    chatCtx.active?.rev,
    chatSel.seq,
    chatSel.sid,
    sessions.detailLoading,
    sessions.pendingVersion,
    sessions.isCurrentTurn,
    clearLiveRun,
    liveOwnerRef,
  ]);

  useEffect(() => {
    const key = focusHandoffKeyRef.current;
    if (!key) return;
    const target = stepToggleRefs.current.get(key);
    if (!target) return;
    focusHandoffKeyRef.current = null;
    target.focus();
  }, [messages, expandedSteps]);

  useEffect(() => {
    if (input.current) {
      input.current.style.height = "auto";
      input.current.style.height = Math.min(180, input.current.scrollHeight) + "px";
    }
  }, [prompt, full]);

  async function handleRecoverPending() {
    const sid = sessions.activeSession?.id;
    if (!sid || recoveringPending) return;
    const pendingEntry = sessions.pendingDescriptorFor(sid);
    if (!pendingEntry || pendingEntry.status === "legacy") return;
    const before = sessions.getContext();
    const selection = sessions.getSelection();
    const stillCurrent = () => {
      const ctx = sessions.getContext();
      const sel = sessions.getSelection();
      return (
        ctx.userId === before.userId &&
        ctx.workspaceId === before.workspaceId &&
        ctx.epoch === before.epoch &&
        ctx.active?.id === sid &&
        sel.seq === selection.seq &&
        sel.sid === sid &&
        sessions.pendingDescriptorFor(sid)?.id === pendingEntry.id
      );
    };
    setRecoveringPending(true);
    setPendingRecoveryError("");
    try {
      const recovered = await api<AgentRecoverResponse>(
        `/agent/sessions/${encodeURIComponent(sid)}/recover`,
        {
          method: "POST",
          body: { turn_id: pendingEntry.id, expected_session_rev: pendingEntry.rev },
        },
      );
      if (!stillCurrent()) return;
      if (recovered?.session) sessions.commitMeta(recovered.session);
      const reopened = await sessions.openSession(sid);
      if (!reopened) return;
      const recoverySelection = sessions.getSelection();
      await new Promise<void>((resolve) => setTimeout(() => resolve(), 0));
      const ctxNow = sessions.getContext();
      const selNow = sessions.getSelection();
      if (
        ctxNow.userId !== before.userId ||
        ctxNow.workspaceId !== before.workspaceId ||
        ctxNow.epoch !== before.epoch ||
        ctxNow.active?.id !== sid ||
        selNow.seq !== recoverySelection.seq ||
        selNow.sid !== sid ||
        pending.current !== null
      ) {
        return;
      }
      sessions.clearPending(sid, pendingEntry.id);
    } catch (err) {
      if (!stillCurrent()) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      const keyText = modelKeyErrorText(err);
      if (status === 409) {
        void sessions.openSession(sid);
        const changed =
          err instanceof Error &&
          (err.message.includes("Agent settings changed") ||
            err.message === "agent_settings_changed");
        setPendingRecoveryError(
          changed ? t("agent.recoveryConfigChanged") : t("agent.sessionStale"),
        );
      } else if (status === 404) {
        setPendingRecoveryError(t("agent.sessionExpired"));
      } else if (keyText) {
        setPendingRecoveryError(keyText);
      } else {
        setPendingRecoveryError(t("agent.pendingRecoveryFailed"));
      }
    } finally {
      setRecoveringPending(false);
    }
  }

  async function discardPendingEntry() {
    const sid = sessions.activeSession?.id;
    if (!sid || recoveringPending) return;
    const pendingEntry = sessions.pendingDescriptorFor(sid);
    if (!pendingEntry) return;
    const before = sessions.getContext();
    const selection = sessions.getSelection();
    const stillCurrent = () => {
      const ctx = sessions.getContext();
      const sel = sessions.getSelection();
      return (
        ctx.userId === before.userId &&
        ctx.workspaceId === before.workspaceId &&
        ctx.epoch === before.epoch &&
        ctx.active?.id === sid &&
        sel.seq === selection.seq &&
        sel.sid === sid &&
        sessions.pendingDescriptorFor(sid)?.id === pendingEntry.id
      );
    };
    setRecoveringPending(true);
    setPendingRecoveryError("");
    try {
      const discarded = await api<AgentDiscardPendingResponse>(
        `/agent/sessions/${encodeURIComponent(sid)}/pending/discard?lang=${currentLanguage()}`,
        {
          method: "POST",
          body: { turn_id: pendingEntry.id, expected_session_rev: pendingEntry.rev },
        },
      );
      if (!stillCurrent()) return;
      sessions.clearPending(sid, pendingEntry.id);
      setMessages((prev) => prev.filter((m) => m.turnId !== pendingEntry.id));
      if (discarded?.session) sessions.commitMeta(discarded.session);
      await sessions.openSession(sid);
    } catch (err) {
      if (!stillCurrent()) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      if (status === 409) {
        void sessions.openSession(sid);
        setPendingRecoveryError(t("agent.sessionStale"));
      } else if (status === 404) {
        setPendingRecoveryError(t("agent.sessionExpired"));
      } else {
        setPendingRecoveryError(t("agent.pendingDiscardFailed"));
      }
    } finally {
      setRecoveringPending(false);
    }
  }

  function stopRunningAgent() {
    const controller = pending.current;
    if (!controller) return;
    stopRequestedRef.current = controller;
    const owner = liveOwnerRef.current;
    if (owner && owner.controller === controller) clearLiveRun(owner.generation);
    controller.abort();
  }

  async function executeAgent(action?: AgentActionType, explicitPrompt?: string) {
    const submittedPrompt = prompt;
    const text = (explicitPrompt ?? prompt).trim();
    if (running || pending.current) return;
    if (!text && !action) return;
    if (sessions.isNavigationDivergent()) return;

    const actionLabelMap: Record<AgentActionType, string> = {
      summarize: t("agent.quickSummarize"),
      suggest_links: t("agent.quickLinks"),
      extract_tasks: t("agent.quickTasks"),
      draft: t("agent.quickDraft"),
      ask: t("agent.quickAsk"),
      continue: t("agent.quickContinue"),
      improve: t("agent.quickImprove"),
      translate: t("agent.quickTranslate"),
      shorten: t("agent.quickShorten"),
      expand: t("agent.quickExpand"),
    };
    const displayPrompt = text || (action ? actionLabelMap[action] : t("agent.quickAsk"));

    const selectedScope = scope;
    if (selectionBusy) return;
    if (selectedScope === "chat" && !savedModel) {
      setMessages((prev) => [
        ...prev,
        {
          id: "err-" + Date.now(),
          role: "assistant",
          error: providerReady ? t("agent.chooseModelRequired") : t("agent.connectRequired"),
          createdAt: "",
        },
      ]);
      return;
    }
    const draftBody = selectedScope === "chat" ? "" : (window.wikiFlushBlock?.() ?? raw);
    const context = [
      selectedScope,
      selectedScope === "chat" ? "" : note?.id || note?.title || "",
      savedModel,
      savedEffort ?? "",
      agentCfg?.config_id ?? "",
      settingsVersion,
    ].join("|");
    const controller = new AbortController();
    pending.current = controller;
    stopRequestedRef.current = null;
    setRunning(true);

    const requestText = text || displayPrompt;
    const noteIdAtStart = selectedScope === "chat" ? null : (note?.id ?? null);
    const draftTitleAtStart = selectedScope === "chat" ? "" : (note?.title ?? "");
    const actionAtStart = action;
    const modelAtStart = savedModel;
    const effortAtStart = savedEffort;
    const configAtStart = agentCfg?.config_id ?? null;
    const langAtStart = lang;
    const contextBefore = sessions.getContext();
    const contextKeyAtStart = contextBefore.key;
    const epochAtStart = contextBefore.epoch;

    const makeBody = (sid: string, rev: number): Readonly<Record<string, unknown>> =>
      Object.freeze({
        session_id: sid,
        expected_session_rev: rev,
        prompt: requestText,
        action: actionAtStart,
        scope: selectedScope,
        note_id: noteIdAtStart,
        draft_title: draftTitleAtStart,
        draft_body: draftBody,
        lang: langAtStart,
        ...(modelAtStart
          ? {
              engine: "llm",
              expected_config_id: configAtStart,
              model: modelAtStart,
              reasoning_effort: effortAtStart,
            }
          : { engine: "local" }),
      }) as Readonly<Record<string, unknown>>;

    let ownerGeneration = 0;
    let liveOwner: LiveRunOwner | null = null;
    const cleanupUnstarted = () => {
      if (liveOwner && liveOwnerRef.current?.generation === liveOwner.generation) {
        clearLiveRun(liveOwner.generation);
      }
      if (pending.current === controller) {
        pending.current = null;
        setRunning(false);
      }
    };
    const stillCurrent = (sid: string, rev: number) => {
      if (pending.current !== controller || controller.signal.aborted) return false;
      if (sessions.isNavigationDivergent()) return false;
      const ctxNow = sessions.getContext();
      const active = ctxNow.active;
      return (
        ctxNow.key === contextKeyAtStart &&
        ctxNow.epoch === epochAtStart &&
        active?.id === sid &&
        active.rev === rev
      );
    };

    try {
      let targetSession = sessions.activeSession;
      if (!targetSession) {
        targetSession = await sessions.createSession(selectedScope);
        if (pending.current !== controller || controller.signal.aborted) {
          cleanupUnstarted();
          return;
        }
        if (!targetSession) {
          pending.current = null;
          setRunning(false);
          setMessages((prev) => [
            ...prev,
            {
              id: "err-" + Date.now(),
              role: "assistant",
              error: t("agent.sessionsUnavailable"),
              createdAt: "",
            },
          ]);
          return;
        }
      }
      let sidAtStart = targetSession.id;
      let revAtStart = targetSession.rev;
      if (!stillCurrent(sidAtStart, revAtStart)) {
        cleanupUnstarted();
        return;
      }
      let baseBody = makeBody(sidAtStart, revAtStart);
      let fingerprint = await payloadFingerprint(baseBody);
      if (!stillCurrent(sidAtStart, revAtStart)) {
        cleanupUnstarted();
        return;
      }
      const serverPending = sessions.serverPendingFor(sidAtStart);
      if (serverPending && serverPending.status === "legacy") {
        cleanupUnstarted();
        return;
      }
      let existingPending = sessions.pendingFor(sidAtStart);
      let localRetryMatched = false;
      if (
        existingPending &&
        (serverPending === null ||
          (serverPending.status === "pending_projection" &&
            existingPending.id === serverPending.id &&
            existingPending.rev === serverPending.rev))
      ) {
        const retryFingerprint =
          existingPending.rev === revAtStart
            ? fingerprint
            : await payloadFingerprint(makeBody(sidAtStart, existingPending.rev));
        if (!stillCurrent(sidAtStart, revAtStart)) {
          cleanupUnstarted();
          return;
        }
        localRetryMatched = retryFingerprint === existingPending.fingerprint;
      }
      const recoverServer = Boolean(serverPending && serverPending.status === "pending_projection");
      if (recoverServer || (existingPending && existingPending.fingerprint !== fingerprint)) {
        const recoverId = recoverServer ? serverPending!.id : existingPending!.id;
        const recoverRev = recoverServer ? serverPending!.rev : existingPending!.rev;
        const previousPendingId = existingPending?.id ?? null;
        const recoveryContext = sessions.getContext();
        let recoverySelection = sessions.getSelection();
        const sameContext = () => {
          const ctx = sessions.getContext();
          const sel = sessions.getSelection();
          return (
            ctx.userId === recoveryContext.userId &&
            ctx.workspaceId === recoveryContext.workspaceId &&
            ctx.epoch === recoveryContext.epoch &&
            ctx.active?.id === recoveryContext.active?.id &&
            sel.seq === recoverySelection.seq &&
            sel.sid === recoverySelection.sid &&
            pending.current === controller &&
            !controller.signal.aborted
          );
        };
        const recoveryStillPending = () =>
          sameContext() &&
          (recoverServer
            ? sessions.serverPendingFor(sidAtStart)?.id === recoverId
            : sessions.pendingFor(sidAtStart)?.id === previousPendingId);
        try {
          const recovered = await api<AgentRecoverResponse>(
            `/agent/sessions/${encodeURIComponent(sidAtStart)}/recover`,
            {
              method: "POST",
              body: {
                turn_id: recoverId,
                expected_session_rev: recoverRev,
              },
            },
          );
          if (!recoveryStillPending()) {
            cleanupUnstarted();
            return;
          }
          if (recovered?.session) sessions.commitMeta(recovered.session);
          const reopened = await sessions.openSession(sidAtStart);
          if (!reopened) {
            cleanupUnstarted();
            return;
          }
          recoverySelection = sessions.getSelection();
          await new Promise<void>((resolve) => setTimeout(() => resolve(), 0));
          if (!sameContext()) {
            cleanupUnstarted();
            return;
          }
          const ctxNow = sessions.getContext();
          const activeAfter = ctxNow.active;
          if (
            ctxNow.key !== contextKeyAtStart ||
            ctxNow.epoch !== epochAtStart ||
            !activeAfter ||
            activeAfter.id !== sidAtStart
          ) {
            cleanupUnstarted();
            return;
          }
          sessions.clearPending(sidAtStart, recoverId);
          if (localRetryMatched) {
            if (promptRef.current === submittedPrompt) setPrompt("");
            cleanupUnstarted();
            return;
          }
          targetSession = activeAfter;
          revAtStart = targetSession.rev;
          baseBody = makeBody(sidAtStart, revAtStart);
          fingerprint = await payloadFingerprint(baseBody);
          if (!stillCurrent(sidAtStart, revAtStart)) {
            cleanupUnstarted();
            return;
          }
          existingPending = sessions.pendingFor(sidAtStart);
        } catch (err) {
          if (!recoveryStillPending()) {
            cleanupUnstarted();
            return;
          }
          const status =
            err && typeof err === "object" && "status" in err
              ? (err as { status?: number }).status
              : 0;
          const activeNow = sessions.getContext().active;
          const loaded = sessions.loadedMessages;
          const transcriptHasTurn =
            loaded !== null &&
            loaded.sessionId === sidAtStart &&
            loaded.items.some((m) => m.turn_id === recoverId || !m.turn_id);
          const canClearLocal =
            !recoverServer && (activeNow?.rev ?? revAtStart) === recoverRev && !transcriptHasTurn;
          if (status === 404 && !recoverServer && canClearLocal) {
            sessions.clearPending(sidAtStart, recoverId);
            setMessages((prev) => prev.filter((m) => m.turnId !== recoverId));
          } else {
            if (status === 409 && !recoverServer) void sessions.openSession(sidAtStart);
            setMessages((prev) => [
              ...prev,
              {
                id: "err-" + Date.now(),
                role: "assistant",
                error: status === 409 ? t("agent.sessionStale") : t("agent.pendingRecoveryFailed"),
                createdAt: "",
              },
            ]);
            pending.current = null;
            setRunning(false);
            return;
          }
        }
      }
      const reuse = Boolean(existingPending && existingPending.fingerprint === fingerprint);
      const turnId = reuse && existingPending ? existingPending.id : crypto.randomUUID();
      const createdAt = reuse && existingPending ? existingPending.createdAt : Date.now();
      if (!stillCurrent(sidAtStart, revAtStart)) {
        cleanupUnstarted();
        return;
      }
      if (
        !sessions.rememberPending(sidAtStart, {
          id: turnId,
          rev: revAtStart,
          fingerprint,
          createdAt,
        })
      ) {
        cleanupUnstarted();
        return;
      }
      const submissionCtx = sessions.getContext();
      const submissionSelection = sessions.getSelection();
      liveOwner = {
        generation: ++liveGenerationRef.current,
        key: submissionCtx.key,
        epoch: submissionCtx.epoch,
        sid: sidAtStart,
        rev: revAtStart,
        selectionSeq: submissionSelection.seq,
        turnId,
        controller,
      };
      if (
        !sessions.isCurrentTurn(
          liveOwner.key,
          liveOwner.epoch,
          liveOwner.sid,
          liveOwner.rev,
          liveOwner.selectionSeq,
          liveOwner.turnId,
        )
      ) {
        clearLiveRun(liveOwner.generation);
        sessions.clearPending(sidAtStart, turnId);
        cleanupUnstarted();
        return;
      }
      pendingTurnRef.current = { sid: sidAtStart, id: turnId, fingerprint };
      const userMsg: AgentMessage = {
        context,
        id: `u-${turnId}`,
        turnId,
        optimistic: true,
        role: "user",
        prompt: displayPrompt,
        createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      };
      setMessages((prev) => [
        ...prev.filter((m) => !(m.turnId === turnId && (m.optimistic || m.error))),
        userMsg,
      ]);
      if ((!actionAtStart || !explicitPrompt) && promptRef.current === submittedPrompt)
        setPrompt("");
      const wireBody = Object.freeze({ ...baseBody, turn_id: turnId });
      const activeOwner = liveOwner;
      liveOwnerRef.current = activeOwner;
      ownerGeneration = activeOwner.generation;
      setLiveRun({
        generation: ownerGeneration,
        sid: sidAtStart,
        turnId,
        stage: null,
        rows: [],
        startedAt: performance.now(),
        manualOpen: null,
      });
      const onAgentProgress = (event: AgentRunProgress) => {
        if (pending.current !== controller || controller.signal.aborted) return;
        if (liveOwnerRef.current?.generation !== ownerGeneration) return;
        if (
          !sessions.isCurrentTurn(
            activeOwner.key,
            activeOwner.epoch,
            activeOwner.sid,
            activeOwner.rev,
            activeOwner.selectionSeq,
            activeOwner.turnId,
          )
        ) {
          return;
        }
        setLiveRun((prev) => {
          if (!prev || prev.generation !== ownerGeneration) return prev;
          if (event.type === "status") return { ...prev, stage: event.stage };
          if (event.type === "step_start") {
            const step: AgentStep = { ...event.step };
            return { ...prev, rows: [...prev.rows, { id: event.id, step }] };
          }
          return {
            ...prev,
            rows: prev.rows.map((row) =>
              row.id === event.id ? { id: row.id, step: { ...event.step } } : row,
            ),
          };
        });
      };
      try {
        const res = await api("/agent/run", {
          method: "POST",
          signal: controller.signal,
          body: wireBody,
          onAgentProgress,
        });
        if (pending.current !== controller || controller.signal.aborted) return;
        if (
          !sessions.isCurrentTurn(
            activeOwner.key,
            activeOwner.epoch,
            activeOwner.sid,
            activeOwner.rev,
            activeOwner.selectionSeq,
            activeOwner.turnId,
          )
        ) {
          clearLiveRun(ownerGeneration);
          return;
        }
        const liveSnapshot =
          liveRunRef.current && liveRunRef.current.generation === ownerGeneration
            ? liveRunRef.current
            : null;
        const manualOpen = liveSnapshot?.manualOpen ?? null;
        const focusWasOnLive = Boolean(
          liveToggleRef.current && document.activeElement === liveToggleRef.current,
        );
        const canonical = res.turn_id || turnId;
        pendingTurnRef.current = null;
        clearLiveRun(ownerGeneration);
        sessions.clearPending(sidAtStart, turnId);
        if (res.session) sessions.commitMeta(res.session);
        setExpandedSteps((prev) => {
          const next = new Set(prev);
          if (manualOpen === true) next.add(canonical);
          else next.delete(canonical);
          return next;
        });
        if (focusWasOnLive && res.steps.length > 0) focusHandoffKeyRef.current = canonical;
        setMessages((prev) => {
          const hasLoadedAssistant = prev.some(
            (m) => m.turnId === canonical && m.role === "assistant" && m.response && !m.error,
          );
          const cleaned = prev.filter((m) => {
            if (m.turnId === turnId && m.optimistic) return false;
            if (m.turnId === turnId && m.error) return false;
            if (m.turnId === canonical && m.error) return false;
            return true;
          });
          if (hasLoadedAssistant) {
            return cleaned.map((m) =>
              m.turnId === canonical && m.role === "assistant" && m.response && !m.error
                ? {
                    ...m,
                    response:
                      res.proposal || !m.response.proposal
                        ? res
                        : { ...res, proposal: m.response.proposal },
                  }
                : m,
            );
          }
          return [
            ...cleaned,
            {
              ...userMsg,
              id: `u-${canonical}`,
              turnId: canonical,
              optimistic: false,
            },
            {
              id: `a-${canonical}`,
              turnId: canonical,
              context,
              role: "assistant",
              response: res,
              source:
                res.replace_allowed && noteIdAtStart
                  ? { id: noteIdAtStart, body: draftBody }
                  : undefined,
              createdAt: new Date().toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              }),
            },
          ];
        });
      } catch (err) {
        if (pending.current !== controller) return;
        if (liveOwner && liveOwnerRef.current?.generation === liveOwner.generation) {
          clearLiveRun(liveOwner.generation);
        }
        if (
          !sessions.isCurrentTurn(
            activeOwner.key,
            activeOwner.epoch,
            activeOwner.sid,
            activeOwner.rev,
            activeOwner.selectionSeq,
            activeOwner.turnId,
          )
        ) {
          return;
        }
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        const rawMsg = errorMessage(err, (k) => t(k));
        const keyText = modelKeyErrorText(err);
        const statusCode = typeof status === "number" ? status : 0;
        const definitePreExecution =
          statusCode >= 400 &&
          statusCode < 500 &&
          statusCode !== 408 &&
          statusCode !== 425 &&
          statusCode !== 429;
        if (definitePreExecution) {
          clearOptimisticPending(sidAtStart, turnId);
        }
        if (status === 409) {
          mismatchReloadKeyRef.current = "";
          refreshSettingsForConflict(contextKeyAtStart, epochAtStart);
        }
        const sourceDenied =
          statusCode === 403 || (statusCode === 409 && rawMsg.includes("Source access changed"));
        if (sourceDenied) {
          const forget = statusCode === 403 && rawMsg.includes("Workspace membership required");
          sessions.invalidateVisibleSession(sidAtStart, forget ? { forget: true } : undefined);
          setMessages([]);
          setExpandedSteps(new Set());
          clearProposalReview();
          if (!forget) void sessions.openSession(sidAtStart);
        } else if (status === 409 && !isModelConfigConflict(rawMsg)) {
          void sessions.openSession(sidAtStart);
        }
        const error =
          controller.signal.aborted || stopRequestedRef.current === controller
            ? t("agent.interrupted")
            : keyText
              ? keyText
              : rawMsg === "session_busy"
                ? t("agent.sessionBusy")
                : rawMsg === "session_stale"
                  ? t("agent.sessionStale")
                  : rawMsg === "chat_unavailable"
                    ? t("agent.sessionsUnavailable")
                    : conflictDetailText(rawMsg) || rawMsg;
        setMessages((prev) => [
          ...prev.filter((m) => !(m.turnId === turnId && m.error)),
          { id: `err-${Date.now()}-${turnId}`, turnId, role: "assistant", error, createdAt: "" },
        ]);
      }
    } catch (err) {
      if (pending.current !== controller) return;
      if (liveOwner && liveOwnerRef.current?.generation === liveOwner.generation) {
        clearLiveRun(liveOwner.generation);
      }
      const keyText = modelKeyErrorText(err);
      const error =
        controller.signal.aborted || stopRequestedRef.current === controller
          ? t("agent.interrupted")
          : keyText || errorMessage(err, (k) => t(k));
      setMessages((prev) => [
        ...prev,
        { id: "err-" + Date.now(), role: "assistant", error, createdAt: "" },
      ]);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        pendingTurnRef.current = null;
        stopRequestedRef.current = null;
        if (liveOwner && liveOwnerRef.current?.generation === liveOwner.generation) {
          clearLiveRun(liveOwner.generation);
        }
        setRunning(false);
      }
    }
  }

  useEffect(() => {
    if (!externalTrigger || externalTrigger.seq === lastSeqRef.current) return;
    lastSeqRef.current = externalTrigger.seq;
    void executeAgent(externalTrigger.action, externalTrigger.prompt);
  }, [externalTrigger?.seq]);

  function toggleSteps(id: string) {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const liveProgressVisible = Boolean(
    liveRun && (liveRun.stage !== null || liveRun.rows.length > 0),
  );
  const liveOpen = liveRun ? liveRun.manualOpen !== false : false;
  function toggleLive() {
    const owner = liveOwnerRef.current;
    if (!owner || pending.current !== owner.controller || owner.controller.signal.aborted) return;
    setLiveRun((prev) =>
      prev && prev.generation === owner.generation
        ? { ...prev, manualOpen: prev.manualOpen === false }
        : prev,
    );
  }

  const actions = [
    ["summarize", "note", t("agent.quickSummarize")],
    ["continue", "pen", t("agent.quickContinue")],
    ["improve", "auto", t("agent.quickImprove")],
    ["translate", "globe", t("agent.quickTranslate")],
    ["suggest_links", "link", t("agent.quickLinks")],
    ["extract_tasks", "check", t("agent.quickTasks")],
    ["draft", "pen", t("agent.quickDraft")],
  ] as const;
  const suggestions = [
    ["search", t("agent.findIdea"), t("agent.findPrompt")],
    ["pen", t("agent.writeIdea"), t("agent.writePrompt")],
    ["check", t("agent.planIdea"), t("agent.planPrompt")],
  ];
  function focusInput() {
    requestAnimationFrame(() => input.current?.focus());
  }
  return (
    <section
      className={
        "agent-panel " + (full ? "agent-full" : "agent-side") + (messages.length ? "" : " is-empty")
      }
      aria-label={t("agent.heading")}
    >
      <div className="chat-toolbar">
        {full && (
          <>
            <button
              className="btn icon chat-nav"
              title={t("sidebar.toggleSidebar")}
              aria-label={t("sidebar.toggleSidebar")}
              onClick={onNavigation}
            >
              <Icon name="panelLeft" />
            </button>
            <button
              className="btn icon"
              title={t("agent.back")}
              aria-label={t("agent.back")}
              onClick={onBack}
            >
              <Icon name="undo" />
            </button>
          </>
        )}
        <span className="chat-title">{title}</span>
        <Menu.Root
          onOpenChange={(open) => {
            if (open) {
              setRenamingId(null);
              void sessions.loadList();
            }
          }}
        >
          <Menu.Trigger
            className="btn icon"
            title={t("agent.sessionsTitle")}
            aria-label={t("agent.sessionsTitle")}
          >
            <Icon name="clock" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              className="pop chat-sessions-pop"
              align="end"
              sideOffset={6}
              collisionPadding={10}
            >
              <div className="chat-sessions-head">
                <span>{t("agent.sessionsTitle")}</span>
                <div className="chat-sessions-head-actions">
                  <button
                    type="button"
                    className="chat-session-icon"
                    title={t("agent.newChat")}
                    aria-label={t("agent.newChat")}
                    disabled={running || sessions.mutating}
                    onClick={() => {
                      sessions.startNewDraft();
                      setMessages([]);
                      setExpandedSteps(new Set());
                      focusInput();
                    }}
                  >
                    <Icon name="plus" />
                  </button>
                </div>
              </div>
              <div className="chat-sessions-list">
                {sessions.loading && sessions.sessions.length === 0 && (
                  <div className="chat-sessions-empty">{t("agent.sessionsLoading")}</div>
                )}
                {!sessions.loading && sessions.sessions.length === 0 && (
                  <div className="chat-sessions-empty">{t("agent.sessionsEmpty")}</div>
                )}
                {sessions.sessions.map((s) => {
                  const isAct = sessions.activeSession?.id === s.id;
                  const isRenaming = renamingId === s.id;
                  return (
                    <div key={s.id} className={"chat-session-row" + (isAct ? " is-active" : "")}>
                      {isRenaming ? (
                        <div
                          className="chat-session-rename"
                          onKeyDown={(e) => {
                            if (e.key === "Escape" || isComposing(e)) return;
                            e.stopPropagation();
                          }}
                        >
                          <input
                            type="text"
                            className="chat-session-rename-input"
                            value={renameDraft}
                            maxLength={80}
                            placeholder={t("agent.renameSessionPlaceholder")}
                            aria-label={t("agent.renameSession")}
                            autoFocus
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (isComposing(e)) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void sessions.renameSession(s.id, s.rev, renameDraft).then((ok) => {
                                  if (ok) setRenamingId(null);
                                });
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setRenamingId(null);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="chat-session-icon"
                            aria-label={t("common.save")}
                            disabled={sessions.mutating || !renameDraft.trim()}
                            onClick={() => {
                              void sessions.renameSession(s.id, s.rev, renameDraft).then((ok) => {
                                if (ok) setRenamingId(null);
                              });
                            }}
                          >
                            <Icon name="ok" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="chat-session-main"
                            disabled={running || sessions.detailLoading}
                            onClick={() => {
                              void sessions.openSession(s.id);
                            }}
                          >
                            <span className="chat-session-title">{s.title}</span>
                            <span className="chat-session-meta">
                              {new Date(s.updated_at).toLocaleDateString(lang)} ·{" "}
                              {Math.floor(s.msg_count / 2)}
                            </span>
                          </button>
                          <div className="chat-session-actions">
                            <button
                              type="button"
                              className="chat-session-icon"
                              aria-label={t("agent.renameSession")}
                              title={t("agent.renameSession")}
                              disabled={running || sessions.mutating}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRenamingId(s.id);
                                setRenameDraft(s.title);
                              }}
                            >
                              <Icon name="pen" />
                            </button>
                            <button
                              type="button"
                              className="chat-session-icon del"
                              aria-label={t("agent.deleteSession")}
                              title={t("agent.deleteSession")}
                              disabled={running || sessions.mutating}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!confirm(t("agent.deleteSessionConfirm"))) return;
                                void sessions.deleteSession(s.id).then((ok) => {
                                  if (
                                    ok &&
                                    isAct &&
                                    sessions.getContext().active === null &&
                                    !sessions.isNavigationDivergent()
                                  ) {
                                    setMessages([]);
                                    setExpandedSteps(new Set());
                                  }
                                });
                              }}
                            >
                              <Icon name="trash" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
              {sessions.error && (
                <div className="chat-sessions-error" role="alert">
                  <span>{sessionErrorText(sessions.error)}</span>
                  <button type="button" className="btn" onClick={() => void sessions.loadList()}>
                    {t("pageActions.retry")}
                  </button>
                </div>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <button
          type="button"
          disabled={running || sessions.mutating}
          className="btn icon"
          title={t("agent.newChat")}
          aria-label={t("agent.newChat")}
          onClick={() => {
            sessions.startNewDraft();
            setMessages([]);
            setPrompt("");
            setExpandedSteps(new Set());
            focusInput();
          }}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className="btn icon"
          title={t("agent.settingsTab")}
          aria-label={t("agent.settingsTab")}
          onClick={onOpenSettings}
        >
          <Icon name="gear" />
        </button>
        <button
          type="button"
          className="btn icon chat-resize"
          onClick={onToggleFull}
          title={full ? t("agent.dock") : t("agent.expand")}
          aria-label={full ? t("agent.dock") : t("agent.expand")}
        >
          <Icon name={full ? "panelRight" : "focus"} />
        </button>
      </div>
      {activePending && !running && (
        <div className="chat-pending-recovery" role="status">
          <span>{pendingRecoveryError || t("agent.pendingRecoveryNotice")}</span>
          <div className="chat-pending-recovery-actions">
            {activePending.status === "pending_projection" && (
              <button
                type="button"
                className="btn"
                disabled={recoveringPending}
                onClick={() => void handleRecoverPending()}
              >
                {t("agent.recoverLastTurn")}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={recoveringPending}
              onClick={() => void discardPendingEntry()}
            >
              {t("agent.discardPending")}
            </button>
          </div>
        </div>
      )}
      <div
        ref={scrollRef}
        className="agent-stream"
        role="log"
        aria-live="off"
        onScroll={(event) => {
          const el = event.currentTarget;
          followingBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
        }}
      >
        {messages.length === 0 && (
          <div className="chat-intro">
            <div className="chat-brand">
              <Icon name="spark" />
              {t("agent.heading")}
            </div>
            <h1>{t("agent.greeting")}</h1>
            <p>{scope === "chat" ? t("agent.noContext") : workspaceName}</p>
          </div>
        )}
        {messages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div key={msg.id} className="agent-msg-user">
                <div className="agent-user-bubble">{msg.prompt}</div>
              </div>
            );
          }
          if (msg.error)
            return (
              <div className="chat-error" key={msg.id} role="alert">
                {msg.error}
                <button
                  className="btn"
                  onClick={() => {
                    setPrompt(messages[messages.indexOf(msg) - 1]?.prompt || "");
                    focusInput();
                  }}
                >
                  {t("agent.editAgain")}
                </button>
              </div>
            );
          const res = msg.response;
          if (!res) return null;
          const proposal = res.proposal && typeof res.proposal === "object" ? res.proposal : null;
          const proposalTurn = Boolean(proposal);
          const proposalValid = Boolean(
            proposal &&
              typeof proposal.proposal_id === "string" &&
              proposal.proposal_id &&
              typeof proposal.turn_id === "string" &&
              proposal.turn_id === msg.turnId &&
              typeof proposal.expires_at === "string" &&
              (proposal.status === "pending" ||
                proposal.status === "approved" ||
                proposal.status === "rejected" ||
                proposal.status === "expired" ||
                proposal.status === "cancelled"),
          );
          const proposalKey =
            proposalValid && proposal
              ? `${activeSessionId}:${proposal.turn_id}:${proposal.proposal_id}`
              : "";
          const showProposal = Boolean(proposalValid && sessionReady && proposal && proposalKey);
          const activeReview = showProposal && review && review.key === proposalKey ? review : null;
          const proposalUncertain = Boolean(showProposal && uncertainKeys.has(proposalKey));
          const proposalUnavailable = Boolean(showProposal && unavailableKeys.has(proposalKey));
          const proposalInFlight = Boolean(
            (activeReview && (activeReview.busy || activeReview.checking)) || proposalUncertain,
          );
          const proposalStatusVal: ProposalStatus = proposal
            ? proposal.status === "pending" &&
              !proposalInFlight &&
              Number.isFinite(Date.parse(proposal.expires_at)) &&
              Date.parse(proposal.expires_at) <= Date.now()
              ? "expired"
              : proposal.status
            : "pending";
          const proposalDisplayStatus = proposalUnavailable ? "unavailable" : proposalStatusVal;
          const preview = activeReview?.preview ?? null;
          const kind = preview?.kind ?? "";
          const isPage = ["create_page", "update_page", "move_page", "trash_page"].includes(kind);
          const isCollection = ["create_collection", "add_collection_property"].includes(kind);
          const isRow = [
            "create_collection_item",
            "update_collection_item",
            "delete_collection_item",
          ].includes(kind);
          const isTemplate = [
            "create_note_template",
            "update_note_template",
            "delete_note_template",
          ].includes(kind);
          const isTemplateApply = kind === "create_page_from_template";
          const destructive =
            kind === "trash_page" ||
            kind === "delete_collection_item" ||
            kind === "delete_note_template";
          const operationLabel =
            kind && PROPOSAL_KINDS.has(kind)
              ? t(`agent.operations.${kind}`)
              : t("agent.proposalHeading");
          const statusLabel = proposalUnavailable
            ? t("agent.proposalUnavailable")
            : proposalStatusVal === "approved"
              ? t("agent.approved")
              : proposalStatusVal === "rejected"
                ? t("agent.rejected")
                : proposalStatusVal === "expired"
                  ? t("agent.expired")
                  : proposalStatusVal === "cancelled"
                    ? t("agent.cancelled")
                    : t("agent.approvalRequired");
          const beforeSnap = preview?.before ?? null;
          const afterSnap = preview?.after ?? null;
          const beforeRev =
            beforeSnap && typeof beforeSnap.rev === "number" ? beforeSnap.rev : null;
          const afterRev = afterSnap && typeof afterSnap.rev === "number" ? afterSnap.rev : null;
          const targetName =
            (afterSnap && typeof afterSnap.title === "string" && afterSnap.title) ||
            (beforeSnap && typeof beforeSnap.title === "string" && beforeSnap.title) ||
            (afterSnap && typeof afterSnap.name === "string" && afterSnap.name) ||
            (beforeSnap && typeof beforeSnap.name === "string" && beforeSnap.name) ||
            preview?.collection?.name ||
            "";
          const revisionText =
            beforeRev !== null && afterRev !== null
              ? beforeRev === afterRev
                ? t("agent.proposalRevisionValue", { rev: afterRev })
                : t("agent.proposalRevisionChange", { from: beforeRev, to: afterRev })
              : afterRev !== null
                ? t("agent.proposalRevisionValue", { rev: afterRev })
                : beforeRev !== null
                  ? t("agent.proposalRevisionValue", { rev: beforeRev })
                  : preview && preview.expected_rev !== null
                    ? t("agent.proposalRevisionValue", { rev: preview.expected_rev })
                    : "";
          const modeLabel =
            preview?.mode === "append"
              ? t("agent.modeAppend")
              : preview?.mode === "replace"
                ? t("agent.modeReplace")
                : preview?.mode === "patch"
                  ? t("agent.modePatch")
                  : "";
          const errorText = activeReview?.errorKey ? proposalErrorText(activeReview.errorKey) : "";
          const dirtyBlocked = Boolean(preview && proposalDirtyBlocked(preview));
          const approveDisabled = Boolean(
            !activeReview ||
              !activeReview.preview ||
              !activeReview.reviewToken ||
              activeReview.loading ||
              activeReview.checking ||
              proposalUncertain ||
              activeReview.busy !== "" ||
              dirtyBlocked ||
              !canEdit ||
              activeReview.errorKey === "role" ||
              activeReview.errorKey === "stale" ||
              proposalStatusVal !== "pending" ||
              !preview,
          );
          const rejectDisabled = Boolean(
            !activeReview ||
              !canEdit ||
              activeReview.loading ||
              activeReview.checking ||
              proposalUncertain ||
              activeReview.busy !== "" ||
              proposalStatusVal !== "pending" ||
              activeReview.errorKey === "role" ||
              !(activeReview.preview || activeReview.errorKey === "stale"),
          );
          const panelId = `agent-proposal-panel-${String(msg.id).replace(/[^a-zA-Z0-9_-]/g, "-")}-${String(proposal?.proposal_id ?? "proposal").replace(/[^a-zA-Z0-9_-]/g, "-")}`;
          const titleId = `${panelId}-title`;
          const disclosureKey = msg.turnId ?? msg.id;
          const isOpen = expandedSteps.has(disclosureKey);
          const activityWarnings: string[] = [];
          for (const step of res.steps) {
            if (step.tool === "tools_fallback") {
              activityWarnings.push(t("agent.fallbackToolsNotice"));
            } else if (step.tool === "llm_fallback") {
              const reasonKey = fallbackReasonKey(step.detail || "");
              activityWarnings.push(t((reasonKey || "agent.fallbackNotice") as never));
            } else if (
              step.status === "error" &&
              (step.tool === "tool_error" || step.tool === "unknown_tool")
            ) {
              const reasonKey = fallbackReasonKey(step.detail || "");
              if (reasonKey) activityWarnings.push(t(reasonKey as never));
            }
          }
          const visibleWarnings = [...new Set(activityWarnings)];
          const chatOnly = typeof msg.context === "string" && msg.context.split("|")[0] === "chat";
          return (
            <div key={msg.id} className="agent-msg-assistant">
              <div className="chat-byline">
                <Icon name="spark" />
                Graphstead <time>{msg.createdAt}</time>
              </div>
              {visibleWarnings.map((warning) => (
                <p key={warning} className="agent-warning" role="status">
                  {warning}
                </p>
              ))}
              {res.steps.length > 0 && (
                <AgentActivity
                  steps={res.steps}
                  mode={res.mode}
                  chatOnly={chatOnly}
                  isOpen={isOpen}
                  onToggle={() => toggleSteps(disclosureKey)}
                  toggleRef={(el) => registerStepToggle(disclosureKey, el)}
                />
              )}

              <AgentAnswer text={res.answer} />

              {showProposal && proposal && (
                <section
                  className={`agent-proposal${destructive ? " is-destructive" : ""}`}
                  aria-labelledby={titleId}
                  data-status={proposalDisplayStatus}
                  data-kind={kind || undefined}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && activeReview) {
                      e.preventDefault();
                      e.stopPropagation();
                      collapseProposalReview(proposalKey);
                      requestAnimationFrame(() => toggleRefs.current.get(proposalKey)?.focus());
                    }
                  }}
                >
                  <div className="agent-proposal-head">
                    <span className="agent-proposal-icon">
                      <Icon name={preview ? (PROPOSAL_ICONS[preview.kind] ?? "pen") : "pen"} />
                    </span>
                    <div className="agent-proposal-heading">
                      <strong id={titleId} className="agent-proposal-title">
                        {operationLabel}
                      </strong>
                      <span
                        className="agent-proposal-status"
                        data-status={proposalDisplayStatus}
                        role="status"
                        tabIndex={-1}
                        ref={(el) => {
                          if (el) statusRefs.current.set(proposalKey, el);
                          else statusRefs.current.delete(proposalKey);
                        }}
                      >
                        {statusLabel}
                      </span>
                    </div>
                    {proposalStatusVal === "pending" && (
                      <button
                        type="button"
                        className="btn line agent-proposal-toggle"
                        aria-expanded={Boolean(activeReview && !activeReview.collapsed)}
                        aria-controls={panelId}
                        aria-busy={Boolean(
                          activeReview &&
                            (activeReview.loading || activeReview.checking || activeReview.busy),
                        )}
                        ref={(el) => {
                          if (el) toggleRefs.current.set(proposalKey, el);
                          else toggleRefs.current.delete(proposalKey);
                        }}
                        onClick={() => void toggleProposal(proposal, activeSessionId)}
                      >
                        {t("agent.reviewChanges")}
                      </button>
                    )}
                  </div>
                  {activeReview && !activeReview.collapsed && (
                    <div
                      id={panelId}
                      className="agent-proposal-body"
                      role="region"
                      aria-label={`${operationLabel} — ${statusLabel}`}
                      aria-busy={Boolean(
                        activeReview.loading || activeReview.checking || activeReview.busy,
                      )}
                    >
                      {activeReview.loading && (
                        <p className="agent-proposal-notice" role="status">
                          {t("agent.proposalLoading")}
                        </p>
                      )}
                      {activeReview.checking && (
                        <p className="agent-proposal-notice" role="status">
                          {t("agent.proposalCheckingStatus")}
                        </p>
                      )}
                      {activeReview.busy && (
                        <p className="agent-proposal-notice" role="status">
                          {t("agent.proposalProcessing")}
                        </p>
                      )}
                      {errorText && (
                        <p className="agent-proposal-error" role="alert">
                          {errorText}
                        </p>
                      )}
                      {dirtyBlocked && (
                        <p className="agent-proposal-error" role="alert">
                          {t("agent.proposalDirtyGuard")}
                        </p>
                      )}
                      {preview && (
                        <>
                          <div className="agent-proposal-meta">
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {t("agent.proposalWorkspace")}
                              </span>
                              <span className="agent-proposal-value">
                                <bdi>{preview.workspace.name}</bdi>{" "}
                                <code
                                  className="agent-proposal-id"
                                  title={preview.workspace.id}
                                  aria-label={preview.workspace.id}
                                >
                                  {shortId(preview.workspace.id)}
                                </code>
                              </span>
                            </div>
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {t("agent.proposalTarget")}
                              </span>
                              <span className="agent-proposal-value">
                                {targetName && <bdi>{targetName}</bdi>}{" "}
                                <code
                                  className="agent-proposal-id"
                                  title={preview.target_id}
                                  aria-label={preview.target_id}
                                >
                                  {shortId(preview.target_id)}
                                </code>
                              </span>
                            </div>
                            {preview.collection && (
                              <div className="agent-proposal-field">
                                <span className="agent-proposal-label">
                                  {t("agent.proposalCollection")}
                                </span>
                                <span className="agent-proposal-value">
                                  <bdi>{preview.collection.name}</bdi>{" "}
                                  <code
                                    className="agent-proposal-id"
                                    title={preview.collection.id}
                                    aria-label={preview.collection.id}
                                  >
                                    {shortId(preview.collection.id)}
                                  </code>
                                </span>
                              </div>
                            )}
                            {preview.template && typeof preview.template.name === "string" && (
                              <div className="agent-proposal-field">
                                <span className="agent-proposal-label">
                                  {t("agent.proposalTemplate")}
                                </span>
                                <span className="agent-proposal-value">
                                  <bdi>{preview.template.name}</bdi>{" "}
                                  <code
                                    className="agent-proposal-id"
                                    title={
                                      typeof preview.template.id === "string"
                                        ? preview.template.id
                                        : undefined
                                    }
                                    aria-label={
                                      typeof preview.template.id === "string"
                                        ? preview.template.id
                                        : undefined
                                    }
                                  >
                                    {shortId(
                                      typeof preview.template.id === "string"
                                        ? preview.template.id
                                        : "",
                                    )}
                                  </code>
                                </span>
                              </div>
                            )}
                            {revisionText && (
                              <div className="agent-proposal-field">
                                <span className="agent-proposal-label">
                                  {t("agent.proposalRevision")}
                                </span>
                                <span className="agent-proposal-value">{revisionText}</span>
                              </div>
                            )}
                            {modeLabel && (
                              <div className="agent-proposal-field">
                                <span className="agent-proposal-label">
                                  {t("agent.proposalMode")}
                                </span>
                                <span className="agent-proposal-value">{modeLabel}</span>
                              </div>
                            )}
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {t("agent.proposalIdLabel")}
                              </span>
                              <code
                                className="agent-proposal-id"
                                title={proposal.proposal_id}
                                aria-label={proposal.proposal_id}
                              >
                                {shortId(proposal.proposal_id)}
                              </code>
                            </div>
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {t("agent.proposalTurnLabel")}
                              </span>
                              <code
                                className="agent-proposal-id"
                                title={proposal.turn_id}
                                aria-label={proposal.turn_id}
                              >
                                {shortId(proposal.turn_id)}
                              </code>
                            </div>
                          </div>
                          {preview.from_path !== null && (
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {preview.kind === "move_page"
                                  ? t("agent.proposalFromPath")
                                  : t("agent.proposalPath")}
                              </span>
                              <div className="agent-proposal-path">
                                {preview.from_path.length === 0 ? (
                                  <span className="agent-proposal-crumb">
                                    {t("agent.proposalRoot")}
                                  </span>
                                ) : (
                                  preview.from_path.map((seg) => (
                                    <React.Fragment key={seg.id}>
                                      <span className="agent-proposal-crumb">
                                        <bdi>{seg.title}</bdi>
                                      </span>
                                      <code
                                        className="agent-proposal-id"
                                        title={seg.id}
                                        aria-label={seg.id}
                                      >
                                        {shortId(seg.id)}
                                      </code>
                                    </React.Fragment>
                                  ))
                                )}
                              </div>
                            </div>
                          )}
                          {preview.to_path !== null && (
                            <div className="agent-proposal-field">
                              <span className="agent-proposal-label">
                                {preview.kind === "move_page"
                                  ? t("agent.proposalToPath")
                                  : t("agent.proposalPath")}
                              </span>
                              <div className="agent-proposal-path">
                                {preview.to_path.length === 0 ? (
                                  <span className="agent-proposal-crumb">
                                    {t("agent.proposalRoot")}
                                  </span>
                                ) : (
                                  preview.to_path.map((seg) => (
                                    <React.Fragment key={seg.id}>
                                      <span className="agent-proposal-crumb">
                                        <bdi>{seg.title}</bdi>
                                      </span>
                                      <code
                                        className="agent-proposal-id"
                                        title={seg.id}
                                        aria-label={seg.id}
                                      >
                                        {shortId(seg.id)}
                                      </code>
                                    </React.Fragment>
                                  ))
                                )}
                              </div>
                            </div>
                          )}
                          <div className="agent-proposal-diff">
                            {(
                              [
                                ["before", preview.before],
                                ["after", preview.after],
                              ] as const
                            ).map(([side, snapshot]) => {
                              const s = snapshot as Record<string, unknown> | null;
                              const body = s && typeof s.body === "string" ? s.body : null;
                              const bytes =
                                s && typeof s.byte_count === "number" ? s.byte_count : null;
                              const props =
                                s && Array.isArray(s.properties)
                                  ? (s.properties as CollectionField[])
                                  : [];
                              const templatePropertyEntries =
                                s &&
                                s.properties &&
                                typeof s.properties === "object" &&
                                !Array.isArray(s.properties)
                                  ? Object.entries(s.properties as Record<string, unknown>)
                                  : [];
                              const templateCollections =
                                s && Array.isArray(s.collections)
                                  ? (s.collections as Record<string, unknown>[])
                                  : [];
                              const templateCollectionIds =
                                s && Array.isArray(s.collection_ids)
                                  ? (s.collection_ids as unknown[])
                                  : [];
                              const previewCollections =
                                isTemplateApply &&
                                side === "after" &&
                                Array.isArray(preview?.collections)
                                  ? (preview.collections as unknown as Record<string, unknown>[])
                                  : [];
                              const templateSnap =
                                isTemplate || (isTemplateApply && side === "before");
                              const applyPage = isTemplateApply && side === "after";
                              const cells =
                                s && Array.isArray(s.cells)
                                  ? (s.cells as Record<string, unknown>[])
                                  : [];
                              const displayPropertyValue = (value: unknown): string => {
                                if (value === null || value === undefined) {
                                  return t("agent.proposalNoValue");
                                }
                                if (typeof value === "boolean") {
                                  return t(value ? "agent.proposalYes" : "agent.proposalNo");
                                }
                                if (Array.isArray(value)) {
                                  return value
                                    .map((item) => visibleContent(String(item)))
                                    .join(", ");
                                }
                                if (typeof value === "string") {
                                  return visibleContent(value);
                                }
                                if (typeof value === "object") {
                                  return visibleContent(JSON.stringify(value));
                                }
                                return String(value);
                              };
                              return (
                                <div className="agent-proposal-pane" key={side}>
                                  <div className="agent-proposal-pane-head">
                                    <strong>
                                      {t(side === "before" ? "agent.before" : "agent.after")}
                                    </strong>
                                    {body !== null && (
                                      <span>
                                        {bytes !== null
                                          ? `${t("agent.proposalBytes", { count: bytes })} · `
                                          : ""}
                                        {t("agent.proposalLineEndings")}:{" "}
                                        {t(lineEndingKey(body) as never)}
                                      </span>
                                    )}
                                  </div>
                                  <div className="agent-proposal-pane-body">
                                    {!s ? (
                                      <span className="agent-proposal-empty">
                                        {t("agent.proposalNotApplicable")}
                                      </span>
                                    ) : templateSnap ? (
                                      <>
                                        {typeof s.name === "string" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalName")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              <bdi>{s.name}</bdi>
                                            </span>
                                          </div>
                                        )}
                                        {"description" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalDescription")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.description === "string" &&
                                              s.description ? (
                                                <bdi>{s.description}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"title_pattern" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalTitlePattern")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.title_pattern === "string" &&
                                              s.title_pattern ? (
                                                <code className="agent-proposal-id">
                                                  {visibleContent(s.title_pattern)}
                                                </code>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"icon" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalIcon")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.icon === "string" && s.icon ? (
                                                <bdi>{s.icon}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"cover" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalCover")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.cover === "string" && s.cover ? (
                                                <bdi>{s.cover}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {typeof s.rev === "number" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalRevision")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {t("agent.proposalRevisionValue", { rev: s.rev })}
                                            </span>
                                          </div>
                                        )}
                                        <div className="agent-proposal-field">
                                          <span className="agent-proposal-label">
                                            {t("agent.proposalPropertyDefaults")}
                                          </span>
                                          {templatePropertyEntries.length === 0 ? (
                                            <span className="agent-proposal-empty">
                                              {t("agent.proposalNoValue")}
                                            </span>
                                          ) : (
                                            <ul className="agent-proposal-properties">
                                              {templatePropertyEntries.map(([pid, value]) => (
                                                <li key={pid} className="agent-proposal-property">
                                                  <div className="agent-proposal-property-head">
                                                    <code
                                                      className="agent-proposal-id"
                                                      title={pid}
                                                      aria-label={pid}
                                                    >
                                                      {shortId(pid)}
                                                    </code>
                                                  </div>
                                                  <div className="agent-proposal-cell-value">
                                                    <bdi>{displayPropertyValue(value)}</bdi>
                                                  </div>
                                                </li>
                                              ))}
                                            </ul>
                                          )}
                                        </div>
                                        <div className="agent-proposal-field">
                                          <span className="agent-proposal-label">
                                            {t("agent.proposalLinkedCollections")}
                                          </span>
                                          {templateCollections.length === 0 &&
                                          templateCollectionIds.length === 0 ? (
                                            <span className="agent-proposal-empty">
                                              {t("agent.proposalNoValue")}
                                            </span>
                                          ) : templateCollections.length > 0 ? (
                                            <ul className="agent-proposal-properties">
                                              {templateCollections.map((col, idx) => (
                                                <li
                                                  key={`${String(col.id ?? idx)}-${idx}`}
                                                  className="agent-proposal-property"
                                                >
                                                  <bdi>
                                                    {typeof col.name === "string"
                                                      ? col.name
                                                      : shortId(String(col.id ?? ""))}
                                                  </bdi>{" "}
                                                  <code
                                                    className="agent-proposal-id"
                                                    title={String(col.id ?? "")}
                                                    aria-label={String(col.id ?? "")}
                                                  >
                                                    {shortId(String(col.id ?? ""))}
                                                  </code>
                                                </li>
                                              ))}
                                            </ul>
                                          ) : (
                                            <ul className="agent-proposal-properties">
                                              {templateCollectionIds.map((cid, idx) => (
                                                <li
                                                  key={`${String(cid)}-${idx}`}
                                                  className="agent-proposal-property"
                                                >
                                                  <code
                                                    className="agent-proposal-id"
                                                    title={String(cid)}
                                                    aria-label={String(cid)}
                                                  >
                                                    {shortId(String(cid))}
                                                  </code>
                                                </li>
                                              ))}
                                            </ul>
                                          )}
                                        </div>
                                        {body !== null && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalBody")}
                                            </span>
                                            <pre className="agent-proposal-pre" dir="ltr">
                                              <bdi>{visibleContent(body)}</bdi>
                                            </pre>
                                          </div>
                                        )}
                                      </>
                                    ) : isPage || applyPage ? (
                                      <>
                                        {typeof s.title === "string" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalTitle")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              <bdi>{s.title}</bdi>
                                            </span>
                                          </div>
                                        )}
                                        {"icon" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalIcon")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.icon === "string" && s.icon ? (
                                                <bdi>{s.icon}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"cover" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalCover")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.cover === "string" && s.cover ? (
                                                <bdi>{s.cover}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {typeof s.rev === "number" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalRevision")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {t("agent.proposalRevisionValue", { rev: s.rev })}
                                            </span>
                                          </div>
                                        )}
                                        {"parent_id" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalParent")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.parent_id === "string" && s.parent_id ? (
                                                <>
                                                  <code
                                                    className="agent-proposal-id"
                                                    title={s.parent_id}
                                                    aria-label={s.parent_id}
                                                  >
                                                    {shortId(s.parent_id)}
                                                  </code>
                                                </>
                                              ) : (
                                                t("agent.proposalRoot")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"deleted" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalDeleted")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {t(
                                                s.deleted
                                                  ? "agent.proposalYes"
                                                  : "agent.proposalNo",
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {typeof s.descendant_count === "number" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalDescendants", {
                                                count: s.descendant_count,
                                              })}
                                            </span>
                                          </div>
                                        )}
                                        {body !== null && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalBody")}
                                            </span>
                                            <pre className="agent-proposal-pre" dir="ltr">
                                              <bdi>{visibleContent(body)}</bdi>
                                            </pre>
                                          </div>
                                        )}
                                        {applyPage && (
                                          <>
                                            <div className="agent-proposal-field">
                                              <span className="agent-proposal-label">
                                                {t("agent.proposalPropertyDefaults")}
                                              </span>
                                              {templatePropertyEntries.length === 0 ? (
                                                <span className="agent-proposal-empty">
                                                  {t("agent.proposalNoValue")}
                                                </span>
                                              ) : (
                                                <ul className="agent-proposal-properties">
                                                  {templatePropertyEntries.map(([pid, value]) => (
                                                    <li
                                                      key={pid}
                                                      className="agent-proposal-property"
                                                    >
                                                      <div className="agent-proposal-property-head">
                                                        <code
                                                          className="agent-proposal-id"
                                                          title={pid}
                                                          aria-label={pid}
                                                        >
                                                          {shortId(pid)}
                                                        </code>
                                                      </div>
                                                      <div className="agent-proposal-cell-value">
                                                        <bdi>{displayPropertyValue(value)}</bdi>
                                                      </div>
                                                    </li>
                                                  ))}
                                                </ul>
                                              )}
                                            </div>
                                            <div className="agent-proposal-field">
                                              <span className="agent-proposal-label">
                                                {t("agent.proposalLinkedCollections")}
                                              </span>
                                              {previewCollections.length === 0 &&
                                              templateCollectionIds.length === 0 ? (
                                                <span className="agent-proposal-empty">
                                                  {t("agent.proposalNoValue")}
                                                </span>
                                              ) : previewCollections.length > 0 ? (
                                                <ul className="agent-proposal-properties">
                                                  {previewCollections.map((col, idx) => (
                                                    <li
                                                      key={`${String(col.id ?? idx)}-${idx}`}
                                                      className="agent-proposal-property"
                                                    >
                                                      <bdi>
                                                        {typeof col.name === "string"
                                                          ? col.name
                                                          : shortId(String(col.id ?? ""))}
                                                      </bdi>{" "}
                                                      <code
                                                        className="agent-proposal-id"
                                                        title={String(col.id ?? "")}
                                                        aria-label={String(col.id ?? "")}
                                                      >
                                                        {shortId(String(col.id ?? ""))}
                                                      </code>
                                                    </li>
                                                  ))}
                                                </ul>
                                              ) : (
                                                <ul className="agent-proposal-properties">
                                                  {templateCollectionIds.map((cid, idx) => (
                                                    <li
                                                      key={`${String(cid)}-${idx}`}
                                                      className="agent-proposal-property"
                                                    >
                                                      <code
                                                        className="agent-proposal-id"
                                                        title={String(cid)}
                                                        aria-label={String(cid)}
                                                      >
                                                        {shortId(String(cid))}
                                                      </code>
                                                    </li>
                                                  ))}
                                                </ul>
                                              )}
                                            </div>
                                            {typeof s.template_id === "string" && (
                                              <div className="agent-proposal-field">
                                                <span className="agent-proposal-label">
                                                  {t("agent.proposalTemplate")}
                                                </span>
                                                <span className="agent-proposal-value">
                                                  <code
                                                    className="agent-proposal-id"
                                                    title={s.template_id}
                                                    aria-label={s.template_id}
                                                  >
                                                    {shortId(s.template_id)}
                                                  </code>
                                                  {typeof s.template_rev === "number" && (
                                                    <>
                                                      {" "}
                                                      {t("agent.proposalTemplateRevision")}:{" "}
                                                      {t("agent.proposalRevisionValue", {
                                                        rev: s.template_rev,
                                                      })}
                                                    </>
                                                  )}
                                                </span>
                                              </div>
                                            )}
                                          </>
                                        )}
                                      </>
                                    ) : isCollection ? (
                                      <>
                                        {typeof s.name === "string" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalTitle")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              <bdi>{s.name}</bdi>
                                            </span>
                                          </div>
                                        )}
                                        {"description" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalDescription")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.description === "string" &&
                                              s.description ? (
                                                <bdi>{s.description}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"icon" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalIcon")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.icon === "string" && s.icon ? (
                                                <bdi>{s.icon}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {("default_view_kind" in s || "default_view" in s) && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalDefaultView")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {(() => {
                                                const kindValue =
                                                  typeof s.default_view_kind === "string"
                                                    ? s.default_view_kind
                                                    : typeof s.default_view === "string"
                                                      ? s.default_view
                                                      : "";
                                                return kindValue
                                                  ? COLLECTION_VIEW_KEYS[kindValue]
                                                    ? t(COLLECTION_VIEW_KEYS[kindValue] as never)
                                                    : kindValue
                                                  : t("agent.proposalNoValue");
                                              })()}
                                            </span>
                                          </div>
                                        )}
                                        <div className="agent-proposal-field">
                                          <span className="agent-proposal-label">
                                            {t("agent.proposalProperties")}
                                          </span>
                                          {props.length === 0 ? (
                                            <span className="agent-proposal-empty">
                                              {t("agent.proposalNoValue")}
                                            </span>
                                          ) : (
                                            <ul className="agent-proposal-properties">
                                              {props.map((prop, idx) => (
                                                <li
                                                  key={`${String(prop.id)}-${idx}`}
                                                  className="agent-proposal-property"
                                                >
                                                  <div className="agent-proposal-property-head">
                                                    <bdi>{String(prop.name)}</bdi>
                                                    <span className="agent-proposal-type">
                                                      {COLLECTION_PROP_TYPES.has(String(prop.type))
                                                        ? t(
                                                            `collections.propTypes.${prop.type}` as never,
                                                          )
                                                        : String(prop.type)}
                                                    </span>
                                                    <code
                                                      className="agent-proposal-id"
                                                      title={String(prop.id)}
                                                      aria-label={String(prop.id)}
                                                    >
                                                      {shortId(String(prop.id))}
                                                    </code>
                                                  </div>
                                                  {Array.isArray(prop.options) &&
                                                    prop.options.length > 0 && (
                                                      <ul className="agent-proposal-options">
                                                        {prop.options.map((opt, oi) => (
                                                          <li key={`${String(opt.value)}-${oi}`}>
                                                            <bdi>{String(opt.value)}</bdi>{" "}
                                                            <span className="agent-proposal-option-color">
                                                              {String(opt.color)}
                                                            </span>
                                                          </li>
                                                        ))}
                                                      </ul>
                                                    )}
                                                </li>
                                              ))}
                                            </ul>
                                          )}
                                        </div>
                                      </>
                                    ) : isRow ? (
                                      <>
                                        {typeof s.title === "string" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalTitle")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              <bdi>{s.title}</bdi>
                                            </span>
                                          </div>
                                        )}
                                        {"icon" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalIcon")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.icon === "string" && s.icon ? (
                                                <bdi>{s.icon}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {"cover" in s && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalCover")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {typeof s.cover === "string" && s.cover ? (
                                                <bdi>{s.cover}</bdi>
                                              ) : (
                                                t("agent.proposalNoValue")
                                              )}
                                            </span>
                                          </div>
                                        )}
                                        {typeof s.position === "number" && (
                                          <div className="agent-proposal-field">
                                            <span className="agent-proposal-label">
                                              {t("agent.proposalPosition")}
                                            </span>
                                            <span className="agent-proposal-value">
                                              {s.position}
                                            </span>
                                          </div>
                                        )}
                                        <div className="agent-proposal-field">
                                          <span className="agent-proposal-label">
                                            {t("agent.proposalCells")}
                                          </span>
                                          {cells.length === 0 ? (
                                            <span className="agent-proposal-empty">
                                              {t("agent.proposalNoValue")}
                                            </span>
                                          ) : (
                                            <ul className="agent-proposal-cells">
                                              {cells.map((cell, idx) => {
                                                const value = cell.value;
                                                let display: string;
                                                if (value === null || value === undefined) {
                                                  display = t("agent.proposalNoValue");
                                                } else if (typeof value === "boolean") {
                                                  display = t(
                                                    value
                                                      ? "agent.proposalYes"
                                                      : "agent.proposalNo",
                                                  );
                                                } else if (Array.isArray(value)) {
                                                  display = value
                                                    .map((item) => String(item))
                                                    .join(", ");
                                                } else if (typeof value === "string") {
                                                  display = visibleContent(value);
                                                } else if (typeof value === "object") {
                                                  display = JSON.stringify(value);
                                                } else {
                                                  display = String(value);
                                                }
                                                return (
                                                  <li
                                                    key={`${String(cell.property_id ?? idx)}-${idx}`}
                                                    className="agent-proposal-cell"
                                                  >
                                                    <div className="agent-proposal-cell-head">
                                                      <bdi>{String(cell.name ?? "")}</bdi>
                                                      <span className="agent-proposal-type">
                                                        {COLLECTION_PROP_TYPES.has(
                                                          String(cell.type),
                                                        )
                                                          ? t(
                                                              `collections.propTypes.${cell.type}` as never,
                                                            )
                                                          : String(cell.type ?? "")}
                                                      </span>
                                                      <code
                                                        className="agent-proposal-id"
                                                        title={String(cell.property_id ?? "")}
                                                        aria-label={String(cell.property_id ?? "")}
                                                      >
                                                        {shortId(String(cell.property_id ?? ""))}
                                                      </code>
                                                    </div>
                                                    <div className="agent-proposal-cell-value">
                                                      <span className="agent-proposal-label">
                                                        {t("agent.proposalValue")}
                                                      </span>{" "}
                                                      <bdi>{display}</bdi>
                                                    </div>
                                                  </li>
                                                );
                                              })}
                                            </ul>
                                          )}
                                        </div>
                                      </>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          {preview.warnings.length > 0 && (
                            <ul className="agent-proposal-warnings">
                              {preview.warnings.map((warning, idx) => (
                                <li
                                  key={`${warning}-${idx}`}
                                  className={`agent-proposal-warning${warning === "permanent_item_delete" || warning === "permanent_template_delete" ? " is-destructive" : ""}`}
                                  role={
                                    warning === "permanent_item_delete" ||
                                    warning === "permanent_template_delete"
                                      ? "alert"
                                      : undefined
                                  }
                                >
                                  <Icon name="warn" />
                                  <span>
                                    {PROPOSAL_WARNINGS[warning]
                                      ? t(PROPOSAL_WARNINGS[warning] as never)
                                      : t("agent.proposalWarningUnknown")}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </>
                      )}
                      {proposalStatusVal === "pending" && (
                        <div className="agent-proposal-actions">
                          <button
                            type="button"
                            className={`btn ${destructive ? "danger" : "pri"} agent-proposal-approve`}
                            disabled={approveDisabled}
                            aria-disabled={approveDisabled}
                            onClick={() => void decideProposal("approve")}
                          >
                            <Icon name={destructive ? "trash" : "ok"} /> {t("agent.approve")}
                          </button>
                          <button
                            type="button"
                            className="btn line agent-proposal-reject"
                            disabled={rejectDisabled}
                            aria-disabled={rejectDisabled}
                            onClick={() => void decideProposal("reject")}
                          >
                            {t("agent.reject")}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {res.citations.length > 0 && (
                <div className="agent-cites">
                  {res.citations.map((c, i) => (
                    <button
                      key={`${c.id}-${c.anchor}-${i}`}
                      type="button"
                      className="agent-cite-pill"
                      onClick={() => onOpenNote(c.id, { anchor: c.anchor })}
                    >
                      <span className="agent-cite-num">[{i + 1}]</span>
                      <span>{c.title}</span>
                    </button>
                  ))}
                </div>
              )}

              {res.suggested_links.length > 0 && (
                <div className="agent-links-cards">
                  {res.suggested_links.map((s) => (
                    <div key={s.id} className="unlinked-row">
                      <div className="unlinked-meta">
                        <b>{s.title}</b>
                        <span>{s.reason}</span>
                      </div>
                      {canEdit && (
                        <button
                          type="button"
                          className="btn line"
                          onClick={() => onInsertWikiLink(s.id, s.title)}
                        >
                          + {t("agent.insertLink")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {res.tasks.length > 0 && (
                <ul className="agent-task-list">
                  {res.tasks.slice(0, 10).map((task, idx) => (
                    <li key={idx} className={task.done ? "done" : ""}>
                      <span>
                        <Icon name={task.done ? "check" : "box"} />
                      </span>
                      <span className="agent-task-text">{task.text}</span>
                      <span className="share-sub">{task.note_title}</span>
                    </li>
                  ))}
                </ul>
              )}

              <div className="agent-msg-actions">
                {canEdit && !proposalTurn && res.insertable_markdown && (
                  <button
                    type="button"
                    className="btn line"
                    onClick={() => onInsertMarkdown(res.insertable_markdown)}
                  >
                    <Icon name="plus" /> {t("agent.insertIntoPage")}
                  </button>
                )}
                {res.source_truncated && (
                  <small className="agent-source-warning" role="status">
                    {t("agent.sourcePartial")}
                  </small>
                )}
                {canEdit &&
                  !proposalTurn &&
                  note?.id &&
                  msg.source?.id === note.id &&
                  res.insertable_markdown && (
                    <button
                      type="button"
                      className="btn line"
                      onClick={() => {
                        if (msg.source?.body !== (window.wikiFlushBlock?.() ?? raw)) {
                          onNotify(t("agent.changedSource"));
                          return;
                        }
                        onReplaceMarkdown(res.insertable_markdown);
                      }}
                    >
                      <Icon name="ok" /> {t("agent.replaceBody")}
                    </button>
                  )}
                {canEdit && !proposalTurn && res.insertable_markdown && (
                  <button
                    type="button"
                    className="btn line"
                    onClick={() =>
                      onCreateFromDraft(
                        res.suggested_title || t("agent.defaultDraftTitle"),
                        res.insertable_markdown,
                      )
                    }
                  >
                    <Icon name="note" /> {t("agent.createNewPage")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn icon"
                  title={t("agent.copyAnswer")}
                  aria-label={t("agent.copyAnswer")}
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(res.insertable_markdown || res.answer)
                      .then(() => onNotify(t("agent.copiedToast")));
                  }}
                >
                  <Icon name="copy" />
                </button>
              </div>
            </div>
          );
        })}

        {liveProgressVisible && liveRun && (
          <div className="agent-msg-assistant agent-live-turn" data-live-turn={liveRun.turnId}>
            <div className="chat-byline">
              <Icon name="spark" />
              Graphstead
            </div>
            <AgentActivity
              live
              rows={liveRun.rows}
              stage={liveRun.stage}
              startedAt={liveRun.startedAt}
              chatOnly={scope === "chat"}
              isOpen={liveOpen}
              onToggle={toggleLive}
              toggleRef={(el) => {
                liveToggleRef.current = el;
              }}
            />
          </div>
        )}

        {running && !liveProgressVisible && (
          <div className="agent-running-row" role="status">
            <span className="agent-spinner" aria-hidden="true" />
            <span>{t("agent.working")}</span>
          </div>
        )}
      </div>

      <div className="chat-bottom">
        <form
          className="agent-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void executeAgent(undefined, prompt);
          }}
        >
          {scope === "chat" && (
            <div className="chat-context chat-context-off">
              <Icon name="lock" />
              <span>{t("agent.toolsOffBadge")}</span>
              <button
                type="button"
                className="chat-switch-ws"
                onClick={() => setScope("workspace")}
              >
                {t("agent.switchToWorkspace")}
              </button>
            </div>
          )}
          {note && scope !== "chat" && (
            <div className="chat-context">
              <Icon name="note" />
              <span>{note.title || t("editor.untitledPlaceholder")}</span>
              <button
                type="button"
                aria-label={t("agent.noContext")}
                onClick={() => setScope("chat")}
              >
                <Icon name="x" />
              </button>
            </div>
          )}
          <textarea
            ref={input}
            aria-label={t("agent.message")}
            maxLength={4000}
            className="agent-composer-input"
            rows={full ? 2 : 1}
            placeholder={t("agent.message")}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !isComposing(e)) {
                e.preventDefault();
                void executeAgent(undefined, prompt);
              }
            }}
          />
          <div className="agent-composer-bar">
            <Menu.Root>
              <Menu.Trigger
                className="btn icon chat-tools"
                disabled={running || scope === "chat"}
                aria-label={t("agent.tools")}
                title={t("agent.tools")}
              >
                <Icon name="plus" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" align="start" sideOffset={8} collisionPadding={10}>
                  <Menu.Label className="lab">{t("agent.tools")}</Menu.Label>
                  {actions.map(([action, icon, label]) => (
                    <Menu.Item
                      key={action}
                      className="it"
                      disabled={!note && !["draft", "extract_tasks"].includes(action)}
                      onSelect={() => void executeAgent(action)}
                    >
                      <Icon name={icon} />
                      {label}
                    </Menu.Item>
                  ))}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
            <select
              className="agent-scope-select"
              value={scope}
              aria-label={t("agent.scopeLabel")}
              onChange={(e) => setScope(e.target.value as ChatScope)}
            >
              <option value="chat">{t("agent.noContext")}</option>
              <option value="workspace">{t("agent.scopeWorkspace")}</option>
              <option value="note">{t("agent.scopeNote")}</option>
              <option value="graph">{t("agent.scopeGraph")}</option>
            </select>
            <Menu.Root
              onOpenChange={(open) => {
                if (open) {
                  setPreviewEffort(null);
                  mismatchReloadKeyRef.current = "";
                  loadModels();
                  requestAnimationFrame(() => searchInputRef.current?.focus());
                } else {
                  setModelQuery("");
                  setPreviewEffort(null);
                }
              }}
            >
              <Menu.Trigger
                className="agent-composer-model"
                disabled={changesLocked}
                title={t("agent.modelMenu")}
                aria-label={`${t("agent.modelMenu")}: ${model}`}
              >
                <span className="agent-composer-model-name">{comboLabel}</span>
                {visibleEffortLabel && (
                  <span className="agent-composer-model-effort">{visibleEffortLabel}</span>
                )}
                <Icon name="chev" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content
                  className="pop agent-model-menu"
                  align="end"
                  side="top"
                  sideOffset={8}
                  collisionPadding={10}
                >
                  <div
                    className="agent-model-search"
                    onKeyDown={(e) => {
                      if (e.key === "Escape" || isComposing(e)) return;
                      e.stopPropagation();
                    }}
                  >
                    <Icon name="search" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      className="agent-model-search-input"
                      value={modelQuery}
                      placeholder={t("agent.searchProvidersModels")}
                      aria-label={t("agent.searchProvidersModels")}
                      onChange={(e) => setModelQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (isComposing(e)) return;
                        if (e.key === "Enter" && matchCount === 1) {
                          const only = groupRows.find((row) => row.items.length === 1);
                          if (only) {
                            e.preventDefault();
                            const item = only.items[0];
                            chooseModel(JSON.stringify([only.group.provider_id, item.id]));
                          }
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={"agent-model-refresh" + (modelsLoading ? " is-spinning" : "")}
                      title={t("agent.retryModels")}
                      aria-label={t("agent.retryModels")}
                      disabled={!providerReady || modelsLoading}
                      onClick={(e) => {
                        e.stopPropagation();
                        loadModels(true);
                      }}
                    >
                      <svg
                        className="ic"
                        viewBox="0 0 20 20"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6L17 7.8" />
                        <path d="M17 3.8v4h-4" />
                      </svg>
                    </button>
                  </div>
                  <div className="agent-model-list">
                    {selectionError && (
                      <Menu.Item className="it agent-model-status" disabled>
                        {selectionError}
                      </Menu.Item>
                    )}
                    {!providerReady && (
                      <Menu.Item className="it agent-model-status" disabled>
                        {t("agent.noModels")}
                      </Menu.Item>
                    )}
                    {providerReady && (
                      <Menu.RadioGroup value={modelValue} onValueChange={chooseModel}>
                        {groupRows.map(({ group, label, items: groupItems }) => (
                          <React.Fragment key={group.provider_id}>
                            <Menu.Label className="agent-model-group-label">{label}</Menu.Label>
                            {groupItems.map((item) => {
                              const rowValue = JSON.stringify([group.provider_id, item.id]);
                              const selected =
                                group.provider_id === savedProviderId && item.id === savedModel;
                              return (
                                <Menu.RadioItem
                                  key={rowValue}
                                  textValue={`${label} ${formatItemLabel(group, item)}`}
                                  className={
                                    "it agent-model-row" + (selected ? " is-selected" : "")
                                  }
                                  value={rowValue}
                                  disabled={changesLocked}
                                >
                                  <Icon name="spark" />
                                  <span>{formatItemLabel(group, item)}</span>
                                  <Menu.ItemIndicator className="agent-model-check">
                                    <Icon name="ok" />
                                  </Menu.ItemIndicator>
                                </Menu.RadioItem>
                              );
                            })}
                            {group.error && (
                              <Menu.Item className="it agent-model-status" disabled>
                                {groupErrorText(group.error)}
                              </Menu.Item>
                            )}
                            {group.error && (
                              <Menu.Item
                                className="it agent-model-retry"
                                onSelect={(e) => {
                                  e.preventDefault();
                                  loadModels(true);
                                }}
                              >
                                <Icon name="undo" />
                                {t("agent.retryModels")}
                              </Menu.Item>
                            )}
                          </React.Fragment>
                        ))}
                      </Menu.RadioGroup>
                    )}
                    {providerReady && modelsLoading && (
                      <Menu.Item className="it agent-model-status" disabled>
                        {t("agent.modelsLoading")}
                      </Menu.Item>
                    )}
                    {providerReady && !modelsLoading && modelsError && (
                      <>
                        <Menu.Item className="it agent-model-status" disabled>
                          {modelsError === "busy"
                            ? t("agent.sessionBusy")
                            : groupErrorText(modelsError)}
                        </Menu.Item>
                        <Menu.Item
                          className="it"
                          onSelect={(e) => {
                            e.preventDefault();
                            mismatchReloadKeyRef.current = "";
                            loadModels(true);
                          }}
                        >
                          <Icon name="undo" />
                          {t("agent.retryModels")}
                        </Menu.Item>
                      </>
                    )}
                    {providerReady &&
                      !modelsLoading &&
                      !modelsError &&
                      groups !== null &&
                      groups.length === 0 && (
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.noModels")}
                        </Menu.Item>
                      )}
                    {providerReady &&
                      !modelsLoading &&
                      !modelsError &&
                      groups !== null &&
                      groups.length > 0 &&
                      totalModels === 0 &&
                      !groups.some((g) => g.error) && (
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.noModels")}
                        </Menu.Item>
                      )}
                    {providerReady &&
                      !modelsLoading &&
                      !modelsError &&
                      groups !== null &&
                      groups.length > 0 &&
                      Boolean(normalizedQuery) &&
                      matchCount === 0 &&
                      groupRows.length === 0 && (
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.noModelMatches")}
                        </Menu.Item>
                      )}
                  </div>
                  {effortHint && (
                    <p className="agent-effort-hint" role="status">
                      {effortHint}
                    </p>
                  )}
                  {effortStale && (
                    <div className="agent-effort-stale" role="alert">
                      <span>{t("agent.effortStale")}</span>
                      <button
                        type="button"
                        className="btn line agent-effort-reset"
                        disabled={changesLocked}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (changesLocked) return;
                          void saveSelection(savedProviderId, savedModel, null);
                        }}
                      >
                        {t("agent.resetEffort")}
                      </button>
                    </div>
                  )}
                  {showEffortSlider && (
                    <div
                      className="agent-effort-bar"
                      onKeyDown={(e) => {
                        if (e.key !== "Escape") e.stopPropagation();
                      }}
                    >
                      <span className="agent-effort-label">{displayedEffortText}</span>
                      <div className="agent-effort-slider-wrap">
                        <div className="agent-effort-track" aria-hidden="true">
                          <div
                            className="agent-effort-fill"
                            style={{
                              width:
                                effortStops.length > 1
                                  ? `calc(9px + (100% - 18px) * ${activeStopIdx / (effortStops.length - 1)} + 9px)`
                                  : "0%",
                            }}
                          />
                          <div className="agent-effort-stops">
                            {effortStops.map((stop, idx) => (
                              <span
                                key={stop ?? "auto"}
                                className={
                                  "agent-effort-dot" +
                                  (idx === activeStopIdx ? " is-active" : "") +
                                  (idx < activeStopIdx ? " is-passed" : "")
                                }
                                style={{
                                  left:
                                    effortStops.length > 1
                                      ? `${(idx / (effortStops.length - 1)) * 100}%`
                                      : "0%",
                                }}
                              />
                            ))}
                          </div>
                        </div>
                        <input
                          type="range"
                          className="agent-effort-range"
                          min={0}
                          max={effortStops.length - 1}
                          step={1}
                          value={activeStopIdx}
                          disabled={changesLocked}
                          aria-label={t("agent.effort")}
                          aria-valuetext={displayedEffortText}
                          onChange={(e) => {
                            const idx = Number(e.target.value);
                            const nextEffort = effortStops[idx] ?? null;
                            setPreviewEffort(nextEffort ?? "");
                          }}
                          onPointerUp={(e) => {
                            commitSliderIndex(Number((e.target as HTMLInputElement).value));
                          }}
                          onPointerCancel={() => {
                            setPreviewEffort(null);
                          }}
                          onKeyUp={(e) => {
                            if (
                              [
                                "ArrowLeft",
                                "ArrowRight",
                                "ArrowUp",
                                "ArrowDown",
                                "Home",
                                "End",
                                "PageUp",
                                "PageDown",
                              ].includes(e.key)
                            ) {
                              commitSliderIndex(Number((e.target as HTMLInputElement).value));
                            }
                          }}
                        />
                      </div>
                    </div>
                  )}
                  <div className="agent-model-footer">
                    {savedModel && providerReady && (
                      <Menu.Item
                        className="it agent-model-footer-item"
                        disabled={changesLocked}
                        onSelect={(e) => {
                          e.preventDefault();
                          if (changesLocked) return;
                          void saveSelection(savedProviderId, "", null);
                        }}
                      >
                        <Icon name="x" />
                        {t("agent.clearModel")}
                      </Menu.Item>
                    )}
                    <Menu.Item className="it agent-model-footer-item" onSelect={onOpenSettings}>
                      <Icon name="gear" />
                      {t("agent.manageModels")}
                    </Menu.Item>
                  </div>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
            {running ? (
              <button
                type="button"
                className="agent-send-btn"
                onClick={stopRunningAgent}
                aria-label={t("agent.stop")}
                title={t("agent.stop")}
              >
                <Icon name="box" />
              </button>
            ) : (
              <button
                type="submit"
                className="agent-send-btn"
                disabled={!prompt.trim() || selectionBusy}
                aria-label={t("agent.sendButton")}
                title={t("agent.sendButton")}
              >
                <Icon name="up" />
              </button>
            )}
          </div>
        </form>
        {!messages.length && (
          <div className="chat-suggestions">
            {suggestions.map(([icon, label, example]) => (
              <button
                type="button"
                key={label}
                onClick={() => {
                  setPrompt(example);
                  focusInput();
                }}
              >
                <Icon name={icon} />
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

const LOCAL_DEFAULTS: Record<"ollama" | "lmstudio", string> = {
  ollama: "http://host.docker.internal:11434/v1",
  lmstudio: "http://host.docker.internal:1234/v1",
};
const BUILTIN_KINDS: AgentProviderKind[] = ["openai", "gemini", "ollama", "lmstudio", "codex"];
type Probe = { ok: boolean; elapsed_ms?: number; model_count?: number; error?: string };
type Connection = {
  running: boolean;
  connected: boolean;
  pending: boolean;
  error?: string;
  model?: string;
};

export function AgentSettingsSection({
  api,
  isMember,
  desktopOwner,
  onNotify,
  onSaved,
}: {
  api: WikiClient;
  isMember: boolean;
  desktopOwner: boolean;
  onNotify: (msg: string) => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<AgentSettings | null>(null);
  const [editing, setEditing] = useState<{
    key: string;
    providerId: string | null;
    kind: AgentProviderKind;
  } | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failed, setFailed] = useState(false);
  const submitAbort = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const opSeq = useRef(0);
  const savedRef = useRef<AgentSettings | null>(null);
  savedRef.current = saved;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [bridge, setBridge] = useState<Connection | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connectRequestedRef = useRef(false);
  const rowActionRefs = useRef(new Map<string, HTMLButtonElement | null>());

  const locked = !isMember || !saved || busy || connecting;

  const kindDisplayName = (kind: AgentProviderKind, fallback: string) => {
    if (kind === "codex") return t("agent.codexProvider");
    if (kind === "openai") return "OpenAI";
    if (kind === "gemini") return "Gemini";
    if (kind === "ollama") return "Ollama";
    if (kind === "lmstudio") return "LM Studio";
    return fallback;
  };
  const keyErrorText = (err: unknown) =>
    err instanceof Error && err.message === "agent_encryption_key_unavailable"
      ? t("agent.serverKeyUnavailable")
      : err instanceof Error && err.message === "agent_credential_unreadable"
        ? t("agent.credentialUnreadable")
        : "";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opSeq.current++;
      submitAbort.current?.abort();
      submitAbort.current = null;
      connectRequestedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api<AgentSettings>("/agent/settings")
      .then((s) => {
        if (!active) return;
        savedRef.current = s;
        setSaved(s);
      })
      .catch(() => {
        if (active) {
          setFailed(true);
          setResult(t("agent.loadFailed"));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  function abortPendingWork() {
    opSeq.current++;
    submitAbort.current?.abort();
    submitAbort.current = null;
    setBusy(false);
  }

  function clearEditorSecrets() {
    setApiKey("");
    setClearKey(false);
  }

  function clearDraftFields() {
    setName("");
    setBaseUrl("");
    setApiKey("");
    setClearKey(false);
  }

  function startEditor(kind: AgentProviderKind, provider: AgentProvider | null, key: string) {
    if (locked) return;
    abortPendingWork();
    setFailed(false);
    setResult("");
    clearDraftFields();
    setEditing({
      key,
      providerId: provider?.provider_id ?? null,
      kind,
    });
    if (kind === "custom") {
      setName(provider?.name ?? "");
      setBaseUrl(provider?.base_url ?? "");
    } else if (kind === "ollama" || kind === "lmstudio") {
      setBaseUrl(provider?.base_url ?? LOCAL_DEFAULTS[kind]);
    }
  }

  function cancelEditor() {
    const key = editingRef.current?.key;
    abortPendingWork();
    setFailed(false);
    setResult("");
    clearDraftFields();
    setEditing(null);
    if (key) {
      requestAnimationFrame(() => rowActionRefs.current.get(key)?.focus());
    }
  }

  function draftPayload(): Record<string, unknown> | null {
    if (!editing) return null;
    const cfg = savedRef.current;
    const original = editing.providerId
      ? ((cfg?.providers || []).find((p) => p.provider_id === editing.providerId) ?? null)
      : null;
    if (editing.providerId && !original) return null;
    const kind = editing.kind;
    const payload: Record<string, unknown> = {
      kind,
      expected_config_id: cfg?.config_id ?? null,
    };
    if (editing.providerId && original) {
      payload.provider_id = editing.providerId;
      payload.expected_provider_rev = original.provider_rev;
    }
    if (kind === "codex") return payload;
    const trimmedKey = apiKey.trim();
    if (kind === "openai" || kind === "gemini") {
      if (trimmedKey) payload.api_key = trimmedKey;
      else if (!original?.has_api_key) return null;
      return payload;
    }
    if (kind === "custom") {
      const trimmedName = name.trim();
      if (!trimmedName) return null;
      payload.name = trimmedName;
    }
    const nextUrl = baseUrl.trim().replace(/\/+$/, "");
    if (!nextUrl) return null;
    payload.base_url = nextUrl;
    const sameUrl = Boolean(original && nextUrl === original.base_url.replace(/\/+$/, ""));
    if (trimmedKey) {
      payload.api_key = trimmedKey;
    } else if (clearKey) {
      payload.api_key = "";
    } else if (original?.has_api_key) {
      if (!sameUrl) return null;
    } else if (original && !sameUrl) {
      payload.api_key = "";
    }
    return payload;
  }

  const draft = editing ? draftPayload() : null;
  const codexIncomplete = Boolean(
    editing?.kind === "codex" && (!bridge?.running || !bridge.connected || bridge.pending),
  );
  const incomplete = !draft || codexIncomplete;

  async function handleConflict() {
    const seqAt = opSeq.current;
    setFailed(true);
    setResult(t("agent.settingsChanged"));
    clearEditorSecrets();
    try {
      const fresh = await api<AgentSettings>("/agent/settings");
      if (!mountedRef.current || opSeq.current !== seqAt) return;
      savedRef.current = fresh;
      setSaved(fresh);
      clearDraftFields();
      setEditing(null);
    } catch {
      // Keep the localized conflict notice visible so the user can retry.
    }
  }

  async function writeDraft(payload: Record<string, unknown>, noticeText?: string) {
    if (!mountedRef.current) return;
    const seq = ++opSeq.current;
    submitAbort.current?.abort();
    const ctrl = new AbortController();
    submitAbort.current = ctrl;
    setBusy(true);
    setFailed(false);
    setResult("");
    try {
      const next = await api<AgentSettings>("/agent/settings", {
        method: "POST",
        signal: ctrl.signal,
        body: payload,
      });
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      savedRef.current = next;
      setSaved(next);
      clearDraftFields();
      setEditing(null);
      onSaved();
      const notice = noticeText ?? t("agent.settingsSavedToast");
      setResult(notice);
      onNotify(notice);
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      const msg = err instanceof Error ? err.message : "";
      if (status === 409 && msg === "agent_provider_exists") {
        setFailed(true);
        setResult(t("agent.providerExists"));
        clearEditorSecrets();
        return;
      }
      if (status === 409) {
        await handleConflict();
        return;
      }
      setFailed(true);
      const keyText = keyErrorText(err);
      setResult(
        keyText ||
          (msg && msg !== "Invalid agent request" && msg !== "Invalid model discovery payload"
            ? msg
            : t("agent.loadFailed")),
      );
    } finally {
      if (mountedRef.current && seq === opSeq.current) {
        submitAbort.current = null;
        setBusy(false);
      }
    }
  }

  async function testDraft() {
    const payload = draftPayload();
    if (locked || !payload || !editing || incomplete) return;
    const seq = ++opSeq.current;
    submitAbort.current?.abort();
    const ctrl = new AbortController();
    submitAbort.current = ctrl;
    setBusy(true);
    setFailed(false);
    setResult("");
    try {
      const probe = await api<Probe>("/agent/test", {
        method: "POST",
        signal: ctrl.signal,
        body: payload,
      });
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      if (!probe.ok) {
        setFailed(true);
        const reasons: Record<string, string> = {
          bridge: t("agent.bridgeOffline"),
          login: t("agent.codexLogin"),
          auth: t("agent.testAuth"),
          quota: t("agent.testQuota"),
          incomplete: t("agent.incomplete"),
          ineligible: t("agent.ineligible"),
          unavailable: t("agent.unavailable"),
          model: t("agent.noModels"),
          request: t("agent.testModel"),
          network: t("agent.testNetwork"),
          timeout: t("agent.testTimeout"),
          endpoint: t("agent.testNetwork"),
          format: t("agent.testMismatch"),
          effort: t("agent.effortUnavailable"),
        };
        setResult(
          reasons[probe.error || ""] ||
            (editing.kind === "codex" ? t("agent.codexFailed") : t("agent.testFailed")),
        );
        return;
      }
      setResult(
        t("agent.testCatalogPassed", {
          count: probe.model_count ?? 0,
          ms: probe.elapsed_ms ?? 0,
        }),
      );
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      const keyText = keyErrorText(err);
      const msg = err instanceof Error ? err.message : "";
      if (status === 409) {
        await handleConflict();
        return;
      }
      setFailed(true);
      setResult(keyText || (msg && msg !== "Invalid agent request" ? msg : t("agent.testFailed")));
    } finally {
      if (mountedRef.current && seq === opSeq.current) {
        submitAbort.current = null;
        setBusy(false);
      }
    }
  }

  async function submitSave() {
    const payload = draftPayload();
    if (locked || !payload || !editing || incomplete) return;
    await writeDraft(payload);
  }

  async function removeProvider(provider: AgentProvider, rowLabel: string) {
    if (locked || provider.kind === "codex") return;
    if (!window.confirm(t("agent.removeConfirm", { name: rowLabel }))) return;
    abortPendingWork();
    const cfg = savedRef.current;
    await writeDraft(
      {
        remove: true,
        provider_id: provider.provider_id,
        expected_provider_rev: provider.provider_rev,
        expected_config_id: cfg?.config_id ?? null,
      },
      t("agent.removed"),
    );
  }

  function maybeAutoRegister(status: Connection | null) {
    if (!connectRequestedRef.current || !status) return;
    if (status.error && !status.connected) {
      connectRequestedRef.current = false;
      return;
    }
    if (!status.connected || status.pending) {
      if (!status.running && !status.pending) connectRequestedRef.current = false;
      return;
    }
    const savedNow = savedRef.current;
    if (!savedNow) return;
    if ((savedNow.providers || []).some((p) => p.kind === "codex")) {
      connectRequestedRef.current = false;
      return;
    }
    if (busyRef.current || editingRef.current) return;
    connectRequestedRef.current = false;
    void writeDraft({ kind: "codex", expected_config_id: savedNow.config_id ?? null });
  }

  async function authorize(action: "login" | "logout") {
    if (locked) return;
    const seq = ++opSeq.current;
    submitAbort.current?.abort();
    const ctrl = new AbortController();
    submitAbort.current = ctrl;
    if (action === "login") connectRequestedRef.current = true;
    setConnecting(true);
    setResult("");
    setFailed(false);
    try {
      const state = await api<Connection>("/agent/desktop-oauth", {
        method: "POST",
        signal: ctrl.signal,
        body: { action },
      });
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      const nextState: Connection = { ...state, running: state.running ?? true };
      setBridge(nextState);
      if (action === "login") maybeAutoRegister(nextState);
      if (action === "logout") {
        if (!nextState.connected) {
          if (nextState.error === "revoke") {
            setFailed(true);
            setResult(t("agent.oauthRevoke"));
          }
          try {
            const fresh = await api<AgentSettings>("/agent/settings");
            if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
            savedRef.current = fresh;
            setSaved(fresh);
            clearDraftFields();
            setEditing(null);
            onSaved();
          } catch {
            // The bridge confirmed logout; settings will refresh on the next interaction.
          }
        }
      }
    } catch {
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      if (action === "logout") {
        try {
          const status = await api<Connection>("/agent/desktop-status");
          if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
          setBridge(status);
          if (!status.connected && status.error === "revoke") {
            setFailed(true);
            setResult(t("agent.oauthRevoke"));
            return;
          }
        } catch {
          if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
          setBridge(null);
        }
      } else {
        connectRequestedRef.current = false;
      }
      setFailed(true);
      setResult(t("agent.codexFailed"));
    } finally {
      if (mountedRef.current && seq === opSeq.current) {
        submitAbort.current = null;
        setConnecting(false);
      }
    }
  }

  useEffect(() => {
    if (!desktopOwner || !isMember) return;
    let active = true;
    const refresh = () => {
      void api<Connection>("/agent/desktop-status")
        .then((status) => {
          if (!active) return;
          setBridge(status);
          maybeAutoRegister(status);
        })
        .catch(() => {
          if (!active) return;
          setBridge(null);
        });
    };
    refresh();
    const timer = window.setInterval(refresh, bridge?.pending ? 1500 : 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [desktopOwner, isMember, bridge?.pending]);

  const rows: {
    key: string;
    kind: AgentProviderKind;
    provider: AgentProvider | null;
    name: string;
  }[] = [];
  for (const kind of BUILTIN_KINDS) {
    if ((kind === "ollama" || kind === "lmstudio" || kind === "codex") && !desktopOwner) continue;
    const provider = (saved?.providers || []).find((p) => p.kind === kind) ?? null;
    rows.push({
      key: provider ? provider.provider_id : `builtin:${kind}`,
      kind,
      provider,
      name: kindDisplayName(kind, ""),
    });
  }
  for (const provider of (saved?.providers || []).filter((p) => p.kind === "custom")) {
    rows.push({
      key: provider.provider_id,
      kind: "custom",
      provider,
      name: provider.name,
    });
  }

  function providerStatus(row: { kind: AgentProviderKind; provider: AgentProvider | null }): {
    text: string;
    connected: boolean;
  } {
    if (row.kind === "codex") {
      if (!bridge) return { text: "…", connected: false };
      if (!bridge.running) return { text: t("agent.bridgeOffline"), connected: false };
      if (bridge.pending) return { text: t("agent.oauthPending"), connected: false };
      if (bridge.connected) return { text: t("agent.oauthConnected"), connected: true };
      return { text: t("agent.disconnected"), connected: false };
    }
    if (!row.provider) return { text: t("agent.disconnected"), connected: false };
    if ((row.kind === "openai" || row.kind === "gemini") && !row.provider.has_api_key) {
      return { text: t("agent.disconnected"), connected: false };
    }
    return { text: t("agent.connected"), connected: true };
  }

  function rowRef(key: string) {
    return (el: HTMLButtonElement | null) => {
      if (el) rowActionRefs.current.set(key, el);
    };
  }

  function renderEditor() {
    if (!editing) return null;
    const cfg = savedRef.current;
    const original = editing.providerId
      ? ((cfg?.providers || []).find((p) => p.provider_id === editing.providerId) ?? null)
      : null;
    const kind = editing.kind;
    const keyOptional = kind === "custom" || kind === "ollama" || kind === "lmstudio";
    const nextUrl = baseUrl.trim().replace(/\/+$/, "");
    const sameUrl = Boolean(original && nextUrl === original.base_url.replace(/\/+$/, ""));
    const keepable =
      Boolean(original?.has_api_key) && (kind === "openai" || kind === "gemini" || sameUrl);
    return (
      <div
        className="agent-provider-editor"
        role="group"
        aria-label={t("agent.provider")}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !isComposing(e)) {
            e.preventDefault();
            e.stopPropagation();
            cancelEditor();
          }
        }}
      >
        {kind === "codex" && (
          <>
            <p className="share-desc">{t("agent.codexInfo")}</p>
            <p className="share-desc">{t("agent.codexConsent")}</p>
          </>
        )}
        {kind === "custom" && (
          <label className="agent-field-label">
            <span>{t("agent.providerName")}</span>
            <input
              className="field"
              type="text"
              maxLength={80}
              value={name}
              disabled={locked}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {(kind === "custom" || kind === "ollama" || kind === "lmstudio") && (
          <label className="agent-field-label">
            <span>{t("agent.baseUrlLabel")}</span>
            <input
              className="field"
              type="url"
              maxLength={256}
              value={baseUrl}
              disabled={locked}
              placeholder={kind === "custom" ? "https://example.invalid/v1" : undefined}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setApiKey("");
                setClearKey(false);
              }}
            />
          </label>
        )}
        {kind !== "codex" && (
          <label className="agent-field-label">
            <span>{t("agent.apiKeyLabel")}</span>
            <input
              className="field"
              type="password"
              autoComplete="new-password"
              maxLength={512}
              value={apiKey}
              disabled={locked}
              placeholder={keepable ? t("agent.keepKey") : t("agent.apiKeyPlaceholder")}
              onChange={(e) => {
                setApiKey(e.target.value);
                if (e.target.value) setClearKey(false);
              }}
            />
          </label>
        )}
        {keyOptional && original?.has_api_key && (
          <label className="agent-check">
            <input
              type="checkbox"
              checked={clearKey}
              disabled={locked}
              onChange={(e) => {
                setClearKey(e.target.checked);
                if (e.target.checked) setApiKey("");
              }}
            />
            <span>{t("agent.clearKey")}</span>
          </label>
        )}
        <div className="agent-registration-actions">
          <button
            type="button"
            className="btn"
            disabled={locked || incomplete}
            onClick={() => void testDraft()}
          >
            {t("agent.test")}
          </button>
          <button type="submit" className="btn pri" disabled={locked || incomplete}>
            {editing.providerId ? t("common.save") : t("agent.register")}
          </button>
          <button type="button" className="btn" onClick={cancelEditor}>
            {t("common.cancel")}
          </button>
        </div>
        <div role={failed ? "alert" : "status"} className={failed ? "agent-warning" : "share-desc"}>
          {busy ? t("agent.testing") : result}
        </div>
      </div>
    );
  }

  return (
    <form
      className="settings-section agent-management"
      onSubmit={(e) => {
        e.preventDefault();
        void submitSave();
      }}
      onChange={() => {
        setResult("");
        setFailed(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && isComposing(e)) e.preventDefault();
      }}
    >
      <strong tabIndex={-1} data-setting-id="agent.provider">
        {t("agent.provider")}
      </strong>
      <p className="share-desc">{t("agent.accountConsent")}</p>
      <p className="share-desc">{t("agent.catalogOnlyTestNotice")}</p>
      <div className="agent-provider-list">
        {rows.map((row) => {
          const provider = row.provider;
          const status = providerStatus(row);
          const isSelected = Boolean(
            saved?.enabled && saved.model && provider && saved.provider_id === provider.provider_id,
          );
          const editingHere = editing?.key === row.key;
          return (
            <React.Fragment key={row.key}>
              <div className="agent-provider-row">
                <span className="agent-provider-name">
                  <span>{row.name}</span>
                  {isSelected && (
                    <span className="agent-provider-selected">{t("agent.active")}</span>
                  )}
                </span>
                <span
                  className="agent-provider-status"
                  data-connected={status.connected ? "true" : "false"}
                  role="status"
                >
                  {status.text}
                </span>
                <div className="agent-provider-actions">
                  {row.kind === "codex" ? (
                    <>
                      {row.provider && !bridge?.pending && (
                        <button
                          type="button"
                          className="btn"
                          disabled={locked}
                          ref={rowRef(row.key)}
                          onClick={() => startEditor("codex", row.provider, row.key)}
                        >
                          {t("agent.editProvider")}
                        </button>
                      )}
                      {bridge?.pending ? (
                        <button
                          type="button"
                          className="btn"
                          disabled={locked}
                          ref={!row.provider ? rowRef(row.key) : undefined}
                          onClick={() => void authorize("logout")}
                        >
                          {t("common.cancel")}
                        </button>
                      ) : (
                        <>
                          {!bridge?.connected && (
                            <button
                              type="button"
                              className="btn pri"
                              disabled={locked || connecting}
                              ref={!row.provider ? rowRef(row.key) : undefined}
                              onClick={() => void authorize("login")}
                            >
                              {t("agent.connect")}
                            </button>
                          )}
                          {!row.provider && bridge?.connected && (
                            <button
                              type="button"
                              className="btn pri"
                              disabled={locked}
                              ref={rowRef(row.key)}
                              onClick={() =>
                                void writeDraft({
                                  kind: "codex",
                                  expected_config_id: saved?.config_id ?? null,
                                })
                              }
                            >
                              {t("agent.register")}
                            </button>
                          )}
                          {(row.provider || bridge?.connected) && (
                            <button
                              type="button"
                              className="btn"
                              disabled={locked}
                              onClick={() => void authorize("logout")}
                            >
                              {t("agent.oauthLogout")}
                            </button>
                          )}
                        </>
                      )}
                    </>
                  ) : provider ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={locked}
                        ref={rowRef(row.key)}
                        onClick={() => startEditor(row.kind, provider, row.key)}
                      >
                        {t("agent.editProvider")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={locked}
                        onClick={() => void removeProvider(provider, row.name)}
                      >
                        {t("agent.remove")}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn pri"
                      disabled={locked}
                      ref={rowRef(row.key)}
                      onClick={() => startEditor(row.kind, null, row.key)}
                    >
                      {t("agent.connect")}
                    </button>
                  )}
                </div>
              </div>
              {editingHere && renderEditor()}
            </React.Fragment>
          );
        })}
      </div>
      <div className="agent-provider-add">
        <button
          type="button"
          className="btn line"
          disabled={locked}
          ref={rowRef("new:custom")}
          onClick={() => startEditor("custom", null, "new:custom")}
        >
          <Icon name="plus" /> {t("agent.addCompatible")}
        </button>
      </div>
      {editing?.key === "new:custom" && renderEditor()}
      {!editing && (
        <div role={failed ? "alert" : "status"} className={failed ? "agent-warning" : "share-desc"}>
          {busy ? t("agent.testing") : result}
        </div>
      )}
    </form>
  );
}
