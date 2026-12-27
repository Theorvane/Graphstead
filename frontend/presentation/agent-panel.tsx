import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Switch from "@radix-ui/react-switch";
import type {
  AgentActionType,
  AgentRunResponse,
  AgentSettings,
  EditorDocument,
  WikiClient,
} from "../contracts/wiki";
import { currentLanguage } from "./i18n";
import { errorMessage, isComposing } from "./events";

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
}

type ChatScope = "note" | "workspace" | "graph" | "chat";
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
  const [recent, setRecent] = useState<Thread[]>([]);
  const lastSeqRef = useRef(0);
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
    lastSeqRef,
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
    recent,
    setRecent,
    agentCfg,
    setAgentCfg,
    lastSeqRef,
    pending,
    switchChat,
  } = chat;
  const input = useRef<HTMLTextAreaElement>(null);
  const title = messages[0]?.prompt || t("agent.newChat");
  const scrollRef = useRef<HTMLDivElement>(null);
  const model = agentCfg?.enabled && agentCfg.model ? agentCfg.model : t("agent.localBadge");

  useEffect(() => {
    let active = true;
    void api<AgentSettings>("/agent/settings")
      .then((next) => {
        if (active) setAgentCfg(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [settingsVersion]);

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

  async function executeAgent(action?: AgentActionType, explicitPrompt?: string) {
    const text = (explicitPrompt ?? prompt).trim();
    if (running || pending.current) return;
    if (!text && !action) return;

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
    const draftBody = selectedScope === "chat" ? "" : (window.wikiFlushBlock?.() ?? raw);
    const context = [
      selectedScope,
      selectedScope === "chat" ? "" : note?.id || note?.title || "",
      model,
      settingsVersion,
    ].join("|");
    const history = messages.slice(-8).flatMap((item, index, list) => {
      const question = list[index - 1];
      if (item.context !== context || !item.response || !question?.prompt) return [];
      return [
        { role: "user", content: question.prompt.slice(0, 1600) },
        { role: "assistant", content: item.response.answer.slice(0, 1600) },
      ];
    });
    const controller = new AbortController();
    pending.current = controller;
    const userMsg: AgentMessage = {
      context,
      id: `u-${Date.now()}`,
      role: "user",
      prompt: displayPrompt,
      createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };
    setMessages((prev) => [...prev, userMsg]);
    if (!action || !explicitPrompt) setPrompt("");
    setRunning(true);

    try {
      const res = await api<AgentRunResponse>("/agent/run", {
        method: "POST",
        signal: controller.signal,
        body: {
          history,
          prompt: text || displayPrompt,
          action,
          scope: selectedScope,
          note_id: selectedScope === "chat" ? null : (note?.id ?? null),
          draft_title: selectedScope === "chat" ? "" : (note?.title ?? ""),
          draft_body: draftBody,
          lang,
        },
      });
      if (pending.current !== controller) return;
      const assistantId = `a-${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        {
          id: assistantId,
          context,
          role: "assistant",
          response: res,
          source: res.replace_allowed && note?.id ? { id: note.id, body: draftBody } : undefined,
          createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        },
      ]);
    } catch (err) {
      if (pending.current !== controller) return;
      const error = controller.signal.aborted
        ? t("agent.interrupted")
        : errorMessage(err, (k) => t(k));
      setMessages((prev) => [
        ...prev,
        { id: "err-" + Date.now(), role: "assistant", error, createdAt: "" },
      ]);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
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
        <Menu.Root>
          <Menu.Trigger
            className="btn icon"
            title={t("agent.recent")}
            aria-label={t("agent.recent")}
          >
            <Icon name="clock" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              className="pop chat-history"
              align="end"
              sideOffset={6}
              collisionPadding={10}
            >
              <Menu.Label className="lab">{t("agent.recent")}</Menu.Label>
              <Menu.Item className="it" disabled>
                <Icon name="check" />
                <span>{title}</span>
              </Menu.Item>
              {recent.map((thread) => (
                <Menu.Item
                  key={thread.id}
                  className="it"
                  disabled={running}
                  onSelect={() => switchChat(thread)}
                >
                  <Icon name="clock" />
                  <span>{thread.messages[0]?.prompt || thread.prompt}</span>
                </Menu.Item>
              ))}
              {recent.length > 0 && (
                <Menu.Item className="it" onSelect={() => setRecent([])}>
                  <Icon name="trash" />
                  {t("agent.clearRecent")}
                </Menu.Item>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <button
          type="button"
          disabled={running}
          className="btn icon"
          title={t("agent.newChat")}
          aria-label={t("agent.newChat")}
          onClick={() => {
            switchChat();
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
                    <span className="agent-step-ok">
                      <Icon name="ok" />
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
                          <span className="agent-step-ok">
                            <Icon name="ok" />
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
            <button
              type="button"
              className="agent-composer-model"
              onClick={onOpenSettings}
              title={t("agent.settingsTab")}
            >
              {model}
            </button>
            {running ? (
              <button
                type="button"
                className="agent-send-btn"
                onClick={() => pending.current?.abort()}
                aria-label={t("agent.stop")}
                title={t("agent.stop")}
              >
                <Icon name="box" />
              </button>
            ) : (
              <button
                type="submit"
                className="agent-send-btn"
                disabled={!prompt.trim()}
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
type Probe = { ok: boolean; elapsed_ms?: number; error?: string };

export function AgentSettingsSection({
  api,
  isOwner,
  desktopOwner,
  onNotify,
  onSaved,
}: {
  api: WikiClient;
  isOwner: boolean;
  desktopOwner: boolean;
  onNotify: (msg: string) => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<AgentSettings | null>(null);
  const initial: Provider = desktopOwner ? "Codex" : "OpenAI";
  const [provider, setProvider] = useState<Provider>(initial);
  const codex = provider === "Codex";
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState(providers[initial]);
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failed, setFailed] = useState(false);
  type Connection = {
    running: boolean;
    connected: boolean;
    pending: boolean;
    error?: string;
    model?: string;
  };
  const [bridge, setBridge] = useState<Connection | null>(null);
  const [connecting, setConnecting] = useState(false);

  async function authorize(action: "login" | "logout") {
    if (locked) return;
    setConnecting(true);
    setResult("");
    try {
      const state = await api<Connection>("/agent/desktop-oauth", {
        method: "POST",
        body: { action },
      });
      setBridge({ ...state, running: true });
    } catch {
      setFailed(true);
      setResult(t("agent.codexFailed"));
    } finally {
      setConnecting(false);
    }
  }

  useEffect(() => {
    if (!codex || !desktopOwner || !isOwner) return;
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
  }, [codex, desktopOwner, isOwner, bridge?.pending]);

  useEffect(() => {
    let active = true;
    void api<AgentSettings>("/agent/settings")
      .then((s) => {
        if (!active) return;
        setSaved(s);
        setEnabled(s.enabled);
        if (s.base_url) {
          setProvider(
            (Object.keys(providers) as Provider[]).find((k) => providers[k] === s.base_url) ||
              "Custom",
          );
          setBaseUrl(s.base_url);
        }
        setModel(s.model || (desktopOwner ? "Codex (ChatGPT)" : ""));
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

  const locked = !isOwner || !saved || busy || connecting;
  const sameHost = baseUrl.trim().replace(/\/+$/, "") === saved?.base_url;
  const hasKey = sameHost && saved?.has_api_key;
  const incomplete =
    (codex && (!bridge?.connected || bridge.pending)) ||
    !model.trim() ||
    !baseUrl.trim() ||
    ((provider === "OpenAI" || provider === "Gemini") && !apiKey.trim() && !hasKey);

  async function submit(kind: "test" | "save" | "remove") {
    if (locked) return;
    if (kind === "remove" && !window.confirm(t("agent.removeConfirm"))) return;
    setBusy(true);
    setFailed(false);
    setResult("");
    try {
      const payload =
        kind === "remove"
          ? { enabled: false, model: "", base_url: "", api_key: "" }
          : {
              enabled,
              model: model.trim(),
              base_url: baseUrl.trim(),
              ...(apiKey.trim() ? { api_key: apiKey.trim() } : sameHost ? {} : { api_key: "" }),
            };
      const changed = !sameHost || model.trim() !== saved.model || !!apiKey.trim();
      let message = "";
      if (kind === "test" || (kind === "save" && (changed || (enabled && !saved.enabled)))) {
        const probe = await api<Probe>("/agent/test", { method: "POST", body: payload });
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
            model: t("agent.testModel"),
            request: t("agent.testModel"),
            network: t("agent.testNetwork"),
            timeout: t("agent.testTimeout"),
            endpoint: t("agent.testNetwork"),
            mismatch: t("agent.testMismatch"),
            format: t("agent.testMismatch"),
          };
          setResult(
            reasons[probe.error || ""] || (codex ? t("agent.codexFailed") : t("agent.testFailed")),
          );
          return;
        }
        message = t("agent.testPassed", { ms: probe.elapsed_ms ?? 0 });
        setResult(message);
      }
      if (kind === "test") return;
      const next = await api<AgentSettings>("/agent/settings", { method: "POST", body: payload });
      setSaved(next);
      setApiKey("");
      setEnabled(next.enabled);
      setModel(next.model);
      setBaseUrl(next.base_url || providers.OpenAI);
      if (!next.base_url) setProvider("OpenAI");
      onSaved();
      const notice = kind === "remove" ? t("agent.removed") : t("agent.settingsSavedToast");
      setResult([message, notice].filter(Boolean).join(" · "));
      onNotify(notice);
    } catch (err) {
      setFailed(true);
      setResult(errorMessage(err, (key) => t(key)));
    } finally {
      setBusy(false);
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
        {saved?.model
          ? saved.model + " · " + (saved.enabled ? t("agent.active") : t("agent.inactive"))
          : t("agent.register")}
      </strong>
      {!isOwner && <p className="share-desc">{t("agent.ownerOnly")}</p>}
      <label className="agent-field-label">
        <span>{t("agent.provider")}</span>
        <select
          className="field"
          value={provider}
          disabled={locked}
          onChange={(e) => {
            const next = e.target.value as Provider;
            setProvider(next);
            setBaseUrl(providers[next]);
            setApiKey("");
            setModel(next === "Codex" ? "Codex (ChatGPT)" : "");
            setEnabled(false);
          }}
        >
          {(Object.keys(providers) as Provider[])
            .filter((k) => desktopOwner || k !== "Codex")
            .map((k) => (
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
                    ? [t("agent.oauthConnected"), bridge.model].filter(Boolean).join(" · ")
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
            <span>{t("agent.modelLabel")}</span>
            <input
              className="field"
              value={model}
              disabled={locked}
              maxLength={128}
              placeholder={provider === "Ollama" ? "qwen2.5:7b" : t("agent.modelHint")}
              onChange={(e) => setModel(e.target.value)}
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
      <div className="set">
        <Icon name="spark" />
        <div>
          <b>{t("agent.externalLlmTitle")}</b>
          <p>{codex ? t("agent.codexConsent") : t("agent.externalLlmDesc")}</p>
        </div>
        <Switch.Root
          type="button"
          className="switch"
          checked={enabled}
          disabled={locked}
          aria-label={t("agent.externalLlmTitle")}
          onCheckedChange={setEnabled}
        />
      </div>
      <p className="share-desc">{codex ? t("agent.codexUsage") : t("agent.testNotice")}</p>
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
          {saved?.model ? t("common.save") : t("agent.register")}
        </button>
        {saved?.model && (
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
