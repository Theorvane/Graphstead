import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import type {
  AgentActionType,
  AgentDiscardPendingResponse,
  AgentModelChoice,
  AgentModelItem,
  AgentModelList,
  AgentRecoverResponse,
  AgentRunResponse,
  AgentSettings,
  ChatScope,
  EditorDocument,
  ReasoningEffort,
  WikiClient,
} from "../contracts/wiki";
import { currentLanguage } from "./i18n";
import { errorMessage, isComposing } from "./events";
import type { useChatSessions } from "./use-chat-sessions";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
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

export function useAgentChat() {
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [scope, setScope] = useState<ChatScope>("workspace");
  const [running, setRunning] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(new Set());
  const [agentCfg, setAgentCfg] = useState<AgentSettings | null>(null);
  const [modelChoice, setModelChoice] = useState<AgentModelChoice | null>(null);
  const [recent, setRecent] = useState<Thread[]>([]);
  const lastSeqRef = useRef(0);
  const settingsSeenRef = useRef(0);
  const pending = useRef<AbortController | null>(null);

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
    lastSeqRef.current = 0;
    setRunning(false);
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
    switchChat,
    reset,
  };
}

function Answer({ text }: { text: string }) {
  // Render simple emphasis and code as React text, never as model-provided HTML.
  return (
    <div className="agent-answer-body">
      {text.split(/(```[\s\S]*?```|\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => {
        if (part.startsWith("```") && part.endsWith("```"))
          return (
            <pre key={index}>
              <code>{part.slice(3, -3).replace(/^[\w-]*\n/, "")}</code>
            </pre>
          );
        if (part.startsWith("**") && part.endsWith("**"))
          return <strong key={index}>{part.slice(2, -2)}</strong>;
        if (part.startsWith("`") && part.endsWith("`"))
          return <code key={index}>{part.slice(1, -1)}</code>;
        return part;
      })}
    </div>
  );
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
  onOpenNote,
  onInsertMarkdown,
  onReplaceMarkdown,
  onCreateFromDraft,
  onInsertWikiLink,
  onOpenSettings,
  onNotify,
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
  onOpenNote: (id: string, opts?: { anchor?: string | null }) => void;
  onInsertMarkdown: (md: string) => void;
  onReplaceMarkdown: (md: string) => void;
  onCreateFromDraft: (title: string, md: string) => void;
  onInsertWikiLink: (id: string, title: string) => void;
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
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
  const appliedDetailSeqRef = useRef(0);
  const pendingTurnRef = useRef<{ sid: string; id: string; fingerprint: string } | null>(null);
  const [recoveringPending, setRecoveringPending] = useState(false);
  const [pendingRecoveryError, setPendingRecoveryError] = useState("");
  const stopRequestedRef = useRef<AbortController | null>(null);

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
  const savedModel = agentCfg?.enabled && agentCfg.model ? agentCfg.model : "";
  const savedEffort: ReasoningEffort | null = savedModel
    ? (agentCfg?.reasoning_effort ?? null)
    : null;
  const providerReady = Boolean(agentCfg?.enabled && agentCfg.config_id);
  const [items, setItems] = useState<AgentModelItem[] | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | "" | null>(null);
  const modelsKeyRef = useRef("");
  const modelsAbort = useRef<AbortController | null>(null);
  const selectionAbort = useRef<AbortController | null>(null);
  const selectionSeq = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const cfgKey = agentCfg?.enabled ? `${settingsVersion}:${agentCfg.config_id ?? ""}` : "";

  const activeItem = items?.find((it) => it.id === savedModel) ?? null;
  const duplicateLabels = new Set<string>();
  if (items) {
    const counts = new Map<string, number>();
    for (const it of items) counts.set(it.label, (counts.get(it.label) ?? 0) + 1);
    for (const [label, count] of counts) if (count > 1) duplicateLabels.add(label);
  }
  const formatItemLabel = (item: AgentModelItem) =>
    duplicateLabels.has(item.label) ? `${item.label} (${item.id})` : item.label;
  const effortLabel = (eff: ReasoningEffort) => t(`agent.effort_${eff}`);
  const modelBaseLabel = !savedModel
    ? t("agent.noModel")
    : activeItem
      ? formatItemLabel(activeItem)
      : savedModel;
  const visibleEffortLabel =
    savedModel && savedEffort && (!activeItem || activeItem.efforts.includes(savedEffort))
      ? effortLabel(savedEffort)
      : "";
  const model = visibleEffortLabel ? `${modelBaseLabel} ${visibleEffortLabel}` : modelBaseLabel;
  const modelValue = savedModel ? "m:" + savedModel : "";
  const normalizedQuery = modelQuery.trim().toLowerCase();
  const filteredItems = (items ?? []).filter((item) => {
    if (!normalizedQuery) return true;
    return (
      item.label.toLowerCase().includes(normalizedQuery) ||
      item.id.toLowerCase().includes(normalizedQuery)
    );
  });
  const effortStops: (ReasoningEffort | null)[] =
    activeItem && activeItem.efforts.length > 0 ? [null, ...activeItem.efforts] : [];
  const committedEffort =
    savedEffort && activeItem?.efforts.includes(savedEffort) ? savedEffort : null;
  const displayedEffort: ReasoningEffort | null =
    previewEffort === null ? committedEffort : previewEffort === "" ? null : previewEffort;
  const activeStopIdx = Math.max(0, effortStops.indexOf(displayedEffort));
  const displayedEffortText = displayedEffort ? effortLabel(displayedEffort) : t("agent.automatic");

  useEffect(() => {
    let active = true;
    modelsAbort.current?.abort();
    modelsAbort.current = null;
    selectionAbort.current?.abort();
    selectionAbort.current = null;
    selectionSeq.current++;
    setSelectionBusy(false);
    setSelectionError("");
    setItems(null);
    setModelsLoading(false);
    setModelsError(false);
    modelsKeyRef.current = "";
    if (settingsVersion !== settingsSeenRef.current) {
      settingsSeenRef.current = settingsVersion;
      setModelChoice(null);
    }
    void api<AgentSettings>("/agent/settings")
      .then((next) => {
        if (!active) return;
        setAgentCfg(next);
        if (next.enabled) {
          void loadModelsFor(`${settingsVersion}:${next.config_id ?? ""}`, true);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      modelsAbort.current?.abort();
      selectionAbort.current?.abort();
    };
  }, [settingsVersion]);

  function loadModelsFor(key: string, force = false) {
    if (!key) return;
    if (!force && (modelsKeyRef.current === key || modelsLoading)) return;
    modelsAbort.current?.abort();
    const ctrl = new AbortController();
    modelsAbort.current = ctrl;
    modelsKeyRef.current = key;
    setModelsLoading(true);
    setModelsError(false);
    void api<AgentModelList>("/agent/models", { signal: ctrl.signal })
      .then((next) => {
        if (ctrl.signal.aborted || modelsKeyRef.current !== key) return;
        const list = Array.isArray(next.items)
          ? next.items
          : (next.models || []).map((id) => ({
              id,
              label: id,
              default_effort: null,
              efforts: [],
            }));
        setItems(list);
        setModelsLoading(false);
      })
      .catch(() => {
        if (ctrl.signal.aborted || modelsKeyRef.current !== key) return;
        modelsKeyRef.current = "";
        setItems(null);
        setModelsLoading(false);
        setModelsError(true);
      });
  }

  function loadModels(force = false) {
    if (!providerReady) return;
    loadModelsFor(cfgKey, force);
  }

  async function saveSelection(nextModel: string, nextEffort: ReasoningEffort | null) {
    if (!agentCfg?.config_id || selectionBusy) return;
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
          expected_config_id: agentCfg.config_id,
          model: nextModel,
          reasoning_effort: nextEffort,
        },
      });
      if (ctrl.signal.aborted || seq !== selectionSeq.current) return;
      setAgentCfg(updated);
      setModelChoice(null);
    } catch (err) {
      if (ctrl.signal.aborted || seq !== selectionSeq.current) return;
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      if (status === 409) {
        void api<AgentSettings>("/agent/settings")
          .then((fresh) => {
            if (seq === selectionSeq.current) setAgentCfg(fresh);
          })
          .catch(() => {});
      }
      setSelectionError(t("agent.selectionFailed"));
    } finally {
      if (seq === selectionSeq.current) {
        selectionAbort.current = null;
        setSelectionBusy(false);
      }
    }
  }

  function chooseModel(value: string) {
    if (!value.startsWith("m:")) return;
    const id = value.slice(2);
    if (!id || id === savedModel) return;
    void saveSelection(id, null);
  }

  function chooseEffort(value: string) {
    if (!savedModel) return;
    const nextEffort = (value || null) as ReasoningEffort | null;
    setPreviewEffort(null);
    if (nextEffort === savedEffort) return;
    void saveSelection(savedModel, nextEffort);
  }

  function commitSliderIndex(index: number) {
    if (effortStops.length === 0) return;
    const clamped = Math.max(0, Math.min(effortStops.length - 1, index));
    const nextEffort = effortStops[clamped] ?? null;
    chooseEffort(nextEffort ?? "");
  }

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, running, full]);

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
      if (status === 409) {
        void sessions.openSession(sid);
        setPendingRecoveryError(t("agent.sessionStale"));
      } else if (status === 404) {
        setPendingRecoveryError(t("agent.sessionExpired"));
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
    const activePending = pendingTurnRef.current;
    if (activePending) sessions.clearPending(activePending.sid, activePending.id);
    pendingTurnRef.current = null;
    const controller = pending.current;
    if (controller) {
      stopRequestedRef.current = controller;
      controller.abort();
    }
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

    const cleanupUnstarted = () => {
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
            loaded.items.some(
              (m) => m.turn_id === recoverId || (m.role === "user" && m.content === requestText),
            );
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
      try {
        const res = await api<AgentRunResponse>("/agent/run", {
          method: "POST",
          signal: controller.signal,
          body: wireBody,
        });
        if (pending.current !== controller) return;
        const ctxAfter = sessions.getContext();
        if (
          ctxAfter.key !== contextKeyAtStart ||
          ctxAfter.epoch !== epochAtStart ||
          ctxAfter.active?.id !== sidAtStart
        ) {
          sessions.clearPending(sidAtStart, turnId);
          pendingTurnRef.current = null;
          return;
        }
        pendingTurnRef.current = null;
        sessions.clearPending(sidAtStart, turnId);
        if (res.session) sessions.commitMeta(res.session);
        const canonical = res.turn_id || turnId;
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
                ? { ...m, response: res }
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
        const status =
          err && typeof err === "object" && "status" in err
            ? (err as { status?: number }).status
            : 0;
        const rawMsg = errorMessage(err, (k) => t(k));
        if (status === 409) {
          void sessions.openSession(sidAtStart);
        }
        const error =
          controller.signal.aborted || stopRequestedRef.current === controller
            ? t("agent.interrupted")
            : rawMsg === "session_busy"
              ? t("agent.sessionBusy")
              : rawMsg === "session_stale"
                ? t("agent.sessionStale")
                : rawMsg === "chat_unavailable"
                  ? t("agent.sessionsUnavailable")
                  : rawMsg;
        setMessages((prev) => [
          ...prev.filter((m) => !(m.turnId === turnId && m.error)),
          { id: `err-${Date.now()}-${turnId}`, turnId, role: "assistant", error, createdAt: "" },
        ]);
      }
    } catch (err) {
      if (pending.current !== controller) return;
      const error =
        controller.signal.aborted || stopRequestedRef.current === controller
          ? t("agent.interrupted")
          : errorMessage(err, (k) => t(k));
      setMessages((prev) => [
        ...prev,
        { id: "err-" + Date.now(), role: "assistant", error, createdAt: "" },
      ]);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        pendingTurnRef.current = null;
        stopRequestedRef.current = null;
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
      <div ref={scrollRef} className="agent-stream" role="log" aria-live="polite">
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
          const isOpen = expandedSteps.has(msg.id);
          const fallback = res.steps.find((step) => step.tool === "llm_fallback");
          const failureLabels: Record<string, string> = {
            quota: t("agent.testQuota"),
            incomplete: t("agent.incomplete"),
            ineligible: t("agent.ineligible"),
            unavailable: t("agent.unavailable"),
          };
          return (
            <div key={msg.id} className="agent-msg-assistant">
              <div className="chat-byline">
                <Icon name="spark" />
                Graphstead <time>{msg.createdAt}</time>
              </div>
              {fallback && (
                <p className="agent-warning" role="status">
                  {failureLabels[fallback.detail || ""] || t("agent.fallbackNotice")}
                </p>
              )}
              {res.steps.length > 0 && (
                <div className="agent-steps-box">
                  <button
                    type="button"
                    className="agent-steps-toggle"
                    aria-expanded={isOpen}
                    onClick={() => toggleSteps(msg.id)}
                  >
                    <span
                      className={
                        res.steps.some((s) => s.status === "error")
                          ? "agent-step-err"
                          : "agent-step-ok"
                      }
                    >
                      <Icon name={res.steps.some((s) => s.status === "error") ? "warn" : "ok"} />
                    </span>
                    <span>{t("agent.stepsSummary", { count: res.steps.length })}</span>
                    <span className="agent-mode-tag">
                      {res.mode === "llm_rag" ? "LLM + RAG" : t("agent.localBadge")}
                    </span>
                    <Icon name="chev" />
                  </button>
                  {isOpen && (
                    <ul className="agent-steps-list">
                      {res.steps.map((s, idx) => (
                        <li key={idx}>
                          <span
                            className={s.status === "error" ? "agent-step-err" : "agent-step-ok"}
                          >
                            <Icon name={s.status === "error" ? "warn" : "ok"} />
                          </span>
                          <b>{s.label}</b>
                          <span className="share-sub">
                            {s.detail === "quota" ? t("agent.testQuota") : s.detail}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <Answer text={res.answer} />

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
                {canEdit && res.insertable_markdown && (
                  <button
                    type="button"
                    className="btn line"
                    onClick={() => onInsertMarkdown(res.insertable_markdown)}
                  >
                    <Icon name="plus" /> {t("agent.insertIntoPage")}
                  </button>
                )}
                {res.source_truncated && <small>{t("agent.truncated")}</small>}
                {canEdit && note?.id && msg.source?.id === note.id && res.insertable_markdown && (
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
                {canEdit && res.insertable_markdown && (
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

        {running && (
          <div className="agent-running-row">
            <span className="agent-spinner" aria-hidden="true" />
            <span>{t("agent.runningLabel")}</span>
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
                disabled={running || selectionBusy}
                title={t("agent.modelMenu")}
                aria-label={`${t("agent.modelMenu")}: ${model}`}
              >
                <span className="agent-composer-model-name">{modelBaseLabel}</span>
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
                      placeholder={t("agent.searchModels")}
                      aria-label={t("agent.searchModels")}
                      onChange={(e) => setModelQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (isComposing(e)) return;
                        if (e.key === "Enter" && filteredItems.length === 1) {
                          e.preventDefault();
                          chooseModel("m:" + filteredItems[0].id);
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
                    <Menu.RadioGroup value={modelValue} onValueChange={chooseModel}>
                      {filteredItems.map((item) => (
                        <Menu.RadioItem
                          key={item.id}
                          className={
                            "it agent-model-row" + (item.id === savedModel ? " is-selected" : "")
                          }
                          value={"m:" + item.id}
                          disabled={selectionBusy}
                        >
                          <Icon name="spark" />
                          <span>{formatItemLabel(item)}</span>
                          <Menu.ItemIndicator className="agent-model-check">
                            <Icon name="ok" />
                          </Menu.ItemIndicator>
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                    {modelsLoading && (
                      <Menu.Item className="it agent-model-status" disabled>
                        {t("agent.modelsLoading")}
                      </Menu.Item>
                    )}
                    {modelsError && (
                      <>
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.discoveryFailed")}
                        </Menu.Item>
                        <Menu.Item
                          className="it"
                          onSelect={(e) => {
                            e.preventDefault();
                            loadModels(true);
                          }}
                        >
                          <Icon name="undo" />
                          {t("agent.retryModels")}
                        </Menu.Item>
                      </>
                    )}
                    {!modelsLoading &&
                      !modelsError &&
                      providerReady &&
                      items !== null &&
                      items.length === 0 && (
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.noModels")}
                        </Menu.Item>
                      )}
                    {!modelsLoading &&
                      !modelsError &&
                      providerReady &&
                      items !== null &&
                      items.length > 0 &&
                      filteredItems.length === 0 && (
                        <Menu.Item className="it agent-model-status" disabled>
                          {t("agent.noModelMatches")}
                        </Menu.Item>
                      )}
                    {!providerReady && (
                      <Menu.Item className="it agent-model-status" disabled>
                        {t("agent.noModels")}
                      </Menu.Item>
                    )}
                  </div>
                  {effortStops.length > 0 && (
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
                          disabled={selectionBusy}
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
                          onKeyUp={(e) => {
                            if (
                              [
                                "ArrowLeft",
                                "ArrowRight",
                                "ArrowUp",
                                "ArrowDown",
                                "Home",
                                "End",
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
                        disabled={selectionBusy}
                        onSelect={(e) => {
                          e.preventDefault();
                          void saveSelection("", null);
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

const providers = {
  Codex: "codex://desktop",
  OpenAI: "https://api.openai.com/v1",
  Ollama: "http://host.docker.internal:11434/v1",
  "LM Studio": "http://host.docker.internal:1234/v1",
  Gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  Custom: "",
};

type Provider = keyof typeof providers;
type Probe = { ok: boolean; elapsed_ms?: number; model_count?: number; error?: string };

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
  const initial: Provider = desktopOwner ? "Codex" : "OpenAI";
  const [provider, setProvider] = useState<Provider>(initial);
  const codex = provider === "Codex";
  const [baseUrl, setBaseUrl] = useState(providers[initial]);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failed, setFailed] = useState(false);
  const submitAbort = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const opSeq = useRef(0);
  type Connection = {
    running: boolean;
    connected: boolean;
    pending: boolean;
    error?: string;
    model?: string;
  };
  const [bridge, setBridge] = useState<Connection | null>(null);
  const [connecting, setConnecting] = useState(false);

  const visibleProviders = (Object.keys(providers) as Provider[]).filter(
    (k) => desktopOwner || (k !== "Codex" && k !== "Ollama" && k !== "LM Studio"),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opSeq.current++;
      submitAbort.current?.abort();
      submitAbort.current = null;
    };
  }, []);

  async function authorize(action: "login" | "logout") {
    if (locked) return;
    const seq = ++opSeq.current;
    submitAbort.current?.abort();
    const ctrl = new AbortController();
    submitAbort.current = ctrl;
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
      setBridge({ ...state, running: true });
      if (action === "logout") {
        setSaved((prev) =>
          prev?.base_url === providers.Codex
            ? {
                enabled: false,
                base_url: "",
                model: "",
                has_api_key: false,
                reasoning_effort: null,
                config_id: null,
              }
            : prev,
        );
        onSaved();
      }
    } catch {
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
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
    if (!codex || !desktopOwner || !isMember) return;
    let active = true;
    const refresh = () => {
      void api<Connection>("/agent/desktop-status")
        .then((status) => {
          if (active) setBridge(status);
        })
        .catch(() => {
          if (active) setBridge(null);
        });
    };
    refresh();
    const timer = window.setInterval(refresh, bridge?.pending ? 1500 : 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [codex, desktopOwner, isMember, bridge?.pending]);

  useEffect(() => {
    let active = true;
    void api<AgentSettings>("/agent/settings")
      .then((s) => {
        if (!active) return;
        setSaved(s);
        if (s.base_url) {
          const matchedProvider =
            visibleProviders.find((k) => providers[k] === s.base_url) || "Custom";
          setProvider(matchedProvider);
          setBaseUrl(s.base_url);
        }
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

  const locked = !isMember || !saved || busy || connecting;
  const sameHost = baseUrl.trim().replace(/\/+$/, "") === saved?.base_url;
  const hasKey = sameHost && saved?.has_api_key;
  const incomplete =
    (codex && (!bridge?.connected || bridge.pending)) ||
    !baseUrl.trim() ||
    ((provider === "OpenAI" || provider === "Gemini") && !apiKey.trim() && !hasKey);

  const savedProviderLabel = saved?.enabled
    ? visibleProviders.find((k) => providers[k] === saved.base_url) === "Codex"
      ? t("agent.codexProvider")
      : visibleProviders.find((k) => providers[k] === saved.base_url) || t("agent.compatible")
    : "";

  async function submit(kind: "test" | "save" | "remove") {
    if (locked) return;
    if (kind === "remove" && !window.confirm(t("agent.removeConfirm"))) return;
    const seq = ++opSeq.current;
    submitAbort.current?.abort();
    const ctrl = new AbortController();
    submitAbort.current = ctrl;
    setBusy(true);
    setFailed(false);
    setResult("");
    try {
      const payload =
        kind === "remove"
          ? { base_url: "", api_key: "" }
          : {
              base_url: baseUrl.trim(),
              ...(codex
                ? {}
                : apiKey.trim()
                  ? { api_key: apiKey.trim() }
                  : sameHost
                    ? {}
                    : { api_key: "" }),
            };
      if (kind === "test") {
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
          };
          setResult(
            reasons[probe.error || ""] || (codex ? t("agent.codexFailed") : t("agent.testFailed")),
          );
          return;
        }
        setResult(
          t("agent.testCatalogPassed", {
            count: probe.model_count ?? 0,
            ms: probe.elapsed_ms ?? 0,
          }),
        );
        return;
      }
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      const next = await api<AgentSettings>("/agent/settings", {
        method: "POST",
        signal: ctrl.signal,
        body: payload,
      });
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      setSaved(next);
      setApiKey("");
      if (!next.base_url) {
        const fallbackProvider = visibleProviders[0] || "OpenAI";
        setProvider(fallbackProvider);
        setBaseUrl(providers[fallbackProvider]);
      } else {
        setBaseUrl(next.base_url);
      }
      onSaved();
      const notice = kind === "remove" ? t("agent.removed") : t("agent.settingsSavedToast");
      setResult(notice);
      onNotify(notice);
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || seq !== opSeq.current) return;
      setFailed(true);
      setResult(errorMessage(err, (key) => t(key)));
    } finally {
      if (mountedRef.current && seq === opSeq.current) {
        submitAbort.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <form
      className="settings-section agent-management"
      onSubmit={(e) => {
        e.preventDefault();
        void submit("save");
      }}
      onChange={() => setResult("")}
    >
      <strong>
        {saved?.enabled ? `${savedProviderLabel} · ${t("agent.active")}` : t("agent.register")}
      </strong>
      <label className="agent-field-label">
        <span>{t("agent.provider")}</span>
        <select
          className="field"
          data-setting-id="agent.provider"
          value={provider}
          disabled={locked}
          onChange={(e) => {
            const next = e.target.value as Provider;
            setProvider(next);
            setBaseUrl(providers[next]);
            setApiKey("");
          }}
        >
          {visibleProviders.map((k) => (
            <option key={k} value={k}>
              {k === "Custom"
                ? t("agent.compatible")
                : k === "Codex"
                  ? t("agent.codexProvider")
                  : k}
            </option>
          ))}
        </select>
      </label>
      {codex ? (
        <div className="codex-summary">
          <div role="status" className="bridge-state" data-online={!!bridge?.connected}>
            {!bridge
              ? "…"
              : !bridge.running
                ? t("agent.bridgeOffline")
                : bridge.pending
                  ? t("agent.oauthPending")
                  : bridge.connected
                    ? t("agent.oauthConnected")
                    : t("agent.codexLogin")}
          </div>
          <p className="share-desc">{t("agent.codexInfo")}</p>
          {bridge?.error && (
            <p role="alert" className="agent-warning">
              {bridge.error === "revoke" ? t("agent.oauthRevoke") : t("agent.codexFailed")}
            </p>
          )}
          <button
            type="button"
            className="btn pri"
            disabled={locked || !bridge?.running}
            onClick={() =>
              void authorize(bridge?.connected || bridge?.pending ? "logout" : "login")
            }
          >
            {bridge?.pending
              ? t("common.cancel")
              : bridge?.connected
                ? t("agent.oauthLogout")
                : "Continue with ChatGPT"}
          </button>
        </div>
      ) : (
        <>
          <label className="agent-field-label">
            <span>{t("agent.baseUrlLabel")}</span>
            <input
              className="field"
              type="url"
              value={baseUrl}
              disabled={locked}
              readOnly={provider !== "Custom"}
              placeholder="https://example.invalid/v1"
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setApiKey("");
              }}
            />
          </label>
          <label className="agent-field-label">
            <span>
              {t("agent.apiKeyLabel")} {hasKey && "(" + t("agent.apiKeyConfigured") + ")"}
            </span>
            <input
              className="field"
              type="password"
              autoComplete="new-password"
              maxLength={512}
              value={apiKey}
              disabled={locked}
              placeholder={hasKey ? t("agent.keepKey") : t("agent.apiKeyPlaceholder")}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        </>
      )}
      <p className="share-desc">{t("agent.selectInChatHint")}</p>
      <p className="share-desc">{codex ? t("agent.codexConsent") : t("agent.accountConsent")}</p>
      <p className="share-desc">{t("agent.catalogOnlyTestNotice")}</p>
      <div className="agent-registration-actions">
        <button
          type="button"
          className="btn"
          disabled={locked || incomplete}
          onClick={() => void submit("test")}
        >
          {t("agent.test")}
        </button>
        <button type="submit" className="btn pri" disabled={locked || incomplete}>
          {saved?.enabled ? t("common.save") : t("agent.register")}
        </button>
        {saved?.enabled && (
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={() => void submit("remove")}
          >
            {t("agent.remove")}
          </button>
        )}
      </div>
      <div role="status" className={failed ? "agent-warning" : "share-desc"}>
        {busy ? t("agent.testing") : result}
      </div>
    </form>
  );
}
