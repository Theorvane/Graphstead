import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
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
  createdAt: string;
}

export function AgentPanel({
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
  externalTrigger,
}: {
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
  externalTrigger?: { seq: number; action: AgentActionType; prompt?: string } | null;
}) {
  const { t } = useTranslation();
  const lang = currentLanguage();
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [scope, setScope] = useState<"note" | "workspace" | "graph">("workspace");
  const [running, setRunning] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(new Set());
  const [agentCfg, setAgentCfg] = useState<AgentSettings | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastSeqRef = useRef<number>(0);

  useEffect(() => {
    void api<AgentSettings>("/agent/settings")
      .then(setAgentCfg)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, running]);

  async function executeAgent(action?: AgentActionType, explicitPrompt?: string) {
    const text = (explicitPrompt ?? prompt).trim();
    if (running) return;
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

    const userMsg: AgentMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      prompt: displayPrompt,
      createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    };
    setMessages((prev) => [...prev, userMsg]);
    if (!explicitPrompt) setPrompt("");
    setRunning(true);

    try {
      const res = await api<AgentRunResponse>("/agent/run", {
        method: "POST",
        body: {
          prompt: text || displayPrompt,
          action,
          scope,
          note_id: note?.id ?? null,
          draft_title: note?.title ?? "",
          draft_body: window.wikiFlushBlock?.() ?? raw,
          lang,
        },
      });
      const assistantId = `a-${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        {
          id: assistantId,
          role: "assistant",
          response: res,
          createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        },
      ]);
    } catch (err) {
      onNotify(errorMessage(err, (k) => t(k)));
    } finally {
      setRunning(false);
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

  return (
    <div className="agent-panel">
      <div className="agent-quick-chips">
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("summarize")}
        >
          ✨ {t("agent.quickSummarize")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("continue")}
        >
          ✍️ {t("agent.quickContinue")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("improve")}
        >
          🪄 {t("agent.quickImprove")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("translate")}
        >
          🌐 {t("agent.quickTranslate")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("suggest_links")}
        >
          🔗 {t("agent.quickLinks")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("extract_tasks")}
        >
          ✅ {t("agent.quickTasks")}
        </button>
        <button
          type="button"
          className="agent-chip"
          disabled={running}
          onClick={() => void executeAgent("draft")}
        >
          📝 {t("agent.quickDraft")}
        </button>
      </div>

      <div ref={scrollRef} className="agent-stream">
        {messages.length === 0 && (
          <div className="agent-welcome">
            <div className="agent-welcome-badge">✦ {t("agent.heading")}</div>
            <p className="share-desc">{t("agent.welcomeDescription")}</p>
            <div className="agent-mode-pill">
              <span className={"rag-dot" + (agentCfg?.enabled ? " ok" : "")} />
              <span>
                {agentCfg?.enabled && agentCfg.model
                  ? t("agent.modeExternal", { model: agentCfg.model })
                  : t("agent.modeLocal")}
              </span>
              <button
                type="button"
                className="agent-link-btn"
                onClick={onOpenSettings}
              >
                {t("common.settings")}
              </button>
            </div>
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
          const res = msg.response;
          if (!res) return null;
          const isOpen = expandedSteps.has(msg.id);
          return (
            <div key={msg.id} className="agent-msg-assistant">
              {res.steps.length > 0 && (
                <div className="agent-steps-box">
                  <button
                    type="button"
                    className="agent-steps-toggle"
                    aria-expanded={isOpen}
                    onClick={() => toggleSteps(msg.id)}
                  >
                    <span className="agent-step-ok">✓</span>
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
                          <span className="agent-step-ok">✓</span>
                          <b>{s.label}</b>
                          <span className="share-sub">{s.detail}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="agent-answer-body">{res.answer}</div>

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
                      <span>{task.done ? "☑" : "☐"}</span>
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
                {canEdit && note && res.insertable_markdown && (
                  <button
                    type="button"
                    className="btn line"
                    onClick={() => onReplaceMarkdown(res.insertable_markdown)}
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

      <form
        className="agent-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void executeAgent(undefined, prompt);
        }}
      >
        <textarea
          className="agent-composer-input"
          rows={2}
          placeholder={t("agent.composerPlaceholder")}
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
          <select
            className="agent-scope-select"
            value={scope}
            aria-label={t("agent.scopeLabel")}
            onChange={(e) => setScope(e.target.value as "note" | "workspace" | "graph")}
          >
            <option value="workspace">{t("agent.scopeWorkspace")}</option>
            <option value="note">{t("agent.scopeNote")}</option>
            <option value="graph">{t("agent.scopeGraph")}</option>
          </select>
          <span className="agent-composer-model">
            {agentCfg?.enabled && agentCfg.model ? agentCfg.model : t("agent.localBadge")}
          </span>
          <button
            type="submit"
            className="agent-send-btn"
            disabled={running || !prompt.trim()}
            aria-label={t("agent.sendButton")}
            title={t("agent.sendButton")}
          >
            ↑
          </button>
        </div>
      </form>
    </div>
  );
}

export function AgentSettingsSection({
  api,
  isOwner,
  onNotify,
}: {
  api: WikiClient;
  isOwner: boolean;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState("http://host.docker.internal:11434/v1");
  const [model, setModel] = useState("qwen2.5:7b");
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<AgentSettings>("/agent/settings")
      .then((s) => {
        setEnabled(s.enabled);
        if (s.base_url) setBaseUrl(s.base_url);
        if (s.model) setModel(s.model);
        setHasKey(s.has_api_key);
      })
      .catch(() => {});
  }, []);

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!isOwner || busy) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        enabled,
        base_url: baseUrl.trim(),
        model: model.trim(),
      };
      if (apiKey.trim()) payload.api_key = apiKey.trim();
      const saved = await api<AgentSettings>("/agent/settings", {
        method: "POST",
        body: payload,
      });
      setHasKey(saved.has_api_key);
      setApiKey("");
      onNotify(t("agent.settingsSavedToast"));
    } catch (err) {
      onNotify(errorMessage(err, (k) => t(k)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="settings-section" onSubmit={saveSettings}>
      <div className="set">
        <Icon name="auto" />
        <div>
          <b>{t("agent.externalLlmTitle")}</b>
          <p>{t("agent.externalLlmDesc")}</p>
        </div>
        <Switch.Root
          className="switch"
          checked={enabled}
          disabled={!isOwner}
          aria-label={t("agent.externalLlmTitle")}
          onCheckedChange={setEnabled}
        />
      </div>
      <label className="agent-field-label">
        <span>{t("agent.baseUrlLabel")}</span>
        <input
          className="field"
          value={baseUrl}
          disabled={!isOwner}
          placeholder="http://host.docker.internal:11434/v1"
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <label className="agent-field-label">
        <span>{t("agent.modelLabel")}</span>
        <input
          className="field"
          value={model}
          disabled={!isOwner}
          placeholder="qwen2.5:7b / gpt-4o-mini"
          onChange={(e) => setModel(e.target.value)}
        />
      </label>
      <label className="agent-field-label">
        <span>
          {t("agent.apiKeyLabel")} {hasKey ? `(${t("agent.apiKeyConfigured")})` : ""}
        </span>
        <input
          className="field"
          type="password"
          value={apiKey}
          disabled={!isOwner}
          placeholder={t("agent.apiKeyPlaceholder")}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </label>
      <button type="submit" className="btn pri" disabled={!isOwner || busy}>
        {t("common.save")}
      </button>
    </form>
  );
}
