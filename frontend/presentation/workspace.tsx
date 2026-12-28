import { databaseRequests } from "./database-requests";
import { ContentIcon, databaseIcon } from "./content-icon";
import * as MD from "../domain/markdown";
import {
  accessFailure,
  citationLink,
  linkAction,
  losesContext,
  unresolvedTitle,
} from "./note-navigation";
import type {
  AcceptShareResponse,
  AgentActionType,
  Annotations,
  Backlink,
  Citation,
  ClientFactory,
  DatabaseDetail,
  DatabaseSummary,
  EditorDocument,
  Graph,
  InstalledPlugin,
  JevPolicy,
  Note,
  NoteSummary,
  Policy,
  SharedNoteSummary,
  Status,
  UserProfile,
  WikiClient,
  WorkspaceSummary,
} from "../contracts/wiki";
import type { Update } from "../domain/editor-state";
import { isComposing, errorMessage } from "./events";
import React, { useEffect, useRef, useState, useReducer, useMemo } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import * as Toggle from "@radix-ui/react-toggle-group";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import { setNonce } from "get-nonce";
setNonce(document.querySelector<HTMLMetaElement>("meta[name=style-nonce]")?.content || "");
import { CommandSearch, type Mode as SearchMode } from "./command-search";
import { KnowledgeSection } from "./knowledge-section";
import { Blocks as RowBlocks } from "./blocks";
import { Blocks as ContinuousBlocks } from "./continuous-blocks";
import { resetNoteScroll } from "./note-scroll";
import { SidebarResize } from "./sidebar-resize";
import { SharePanel } from "./share-modal";
import { PublicShareView } from "./public-share-view";
import { ObsidianGraph } from "./obsidian-graph";
import { CommandPalettePanel, type PaletteCommand } from "./command-palette";
import { PluginMarketplacePanel } from "./plugin-marketplace";
import { AgentPanel, AgentSettingsSection, useAgentChat } from "./agent-panel";
import { CreateDatabasePanel, DatabaseView } from "./database-view";
import {
  BUILTIN_TEMPLATES,
  buildStructuredRagPrompt,
  collectWorkspaceTags,
  countMarkdownStats,
  formatDailyTitle,
  renderTemplateString,
} from "./plugin-runtime";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { MovePagePanel } from "./move-page-modal";
import { IconPickerMenu, PageCoverBanner } from "./page-cover";
import { DesignSystem, useThemePreset } from "./design-system";
import { SubpageStrip, WikiLinkPickerPanel } from "./wikilink-picker";
import { AdminAuthSection, McpTokensSection } from "./admin-mcp-sections";
import { canReparent, pageRows } from "./page-tree";
import { currentLanguage, setLanguage, type Language } from "./i18n";
import { createWorkspaceService } from "../application/workspace-service";
import { initialEditorState, editorReducer } from "../domain/editor-state";
import { canClearDirty, emptyHistory, recordEdit } from "../domain/document";
function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}
function Button({
  icon,
  label,
  children,
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: string;
  label?: string;
}) {
  return (
    <button
      className={"btn " + className}
      aria-label={label || undefined}
      title={label || undefined}
      {...props}
    >
      {icon && <Icon name={icon} />} {children}
    </button>
  );
}
function Segment({
  value,
  onChange,
  label,
  items,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  items: [string, string, string?][];
}) {
  return (
    <Toggle.Root
      type="single"
      className="seg"
      value={value}
      onValueChange={(v) => v && onChange(v)}
      aria-label={label}
    >
      {items.map(([v, text, cls]) => (
        <Toggle.Item key={v} value={v} className={cls || ""} aria-checked={value === v}>
          {text}
        </Toggle.Item>
      ))}
    </Toggle.Root>
  );
}
function Modal({
  open,
  onOpenChange,
  title,
  className = "dlg",
  onCloseFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  className?: string;
  onCloseFocus?: () => boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const previous = useRef(false),
    focus = useRef<HTMLElement | null>(null);
  if (open && !previous.current) focus.current = document.activeElement as HTMLElement | null;
  previous.current = open;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className={"radix-content " + className}
          onEscapeKeyDown={(e) => {
            if (isComposing(e)) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (!onCloseFocus?.()) focus.current?.focus();
          }}
        >
          <Dialog.Title className="vh">{title}</Dialog.Title>
          <Dialog.Description className="vh">
            {t("common.modalDescription", { title })}
          </Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
type FlowItem = { n: { id: string; title: string }; kind?: string };
function Flow({
  note,
  data,
  onOpen,
  big = false,
}: {
  note: EditorDocument | null;
  data: Graph;
  onOpen: (id: string) => unknown;
  big?: boolean;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null),
    [paths, setPaths] = useState<{ d: string; kind: string }[]>([]);
  const incoming = data.edges.filter((e) => e.target === note?.id),
    outgoing = data.edges.filter((e) => e.source === note?.id);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const draw = () => {
      const base = el.getBoundingClientRect(),
        center = el.querySelector(".lane.me .node");
      if (!center) return;
      const middle = center.getBoundingClientRect(),
        vertical = getComputedStyle(el).flexDirection === "column";
      setPaths(
        [...el.querySelectorAll<HTMLElement>(".lane:not(.me) .node")].map((n) => {
          const r = n.getBoundingClientRect(),
            incoming = n.closest(".lane")?.classList.contains("in") ?? false;
          const a = incoming ? r : middle,
            b = incoming ? middle : r;
          const x1 = (vertical ? a.left + a.width / 2 : a.right) - base.left,
            y1 = (vertical ? a.bottom : a.top + a.height / 2) - base.top,
            x2 = (vertical ? b.left + b.width / 2 : b.left) - base.left,
            y2 = (vertical ? b.top : b.top + b.height / 2) - base.top;
          return {
            d: vertical
              ? `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`
              : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`,
            kind: (incoming ? "in" : "out") + (n.dataset.kind === "automatic" ? " auto" : ""),
          };
        }),
      );
    };
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    draw();
    return () => observer.disconnect();
  }, [data, note?.id, big]);
  if (!note?.id) return <p className="none">{t("flow.saveFirst")}</p>;
  const connected = (edges: Graph["edges"], endpoint: "source" | "target"): FlowItem[] =>
    edges.flatMap((e) => {
      const n = data.nodes.find((n) => n.id === e[endpoint]);
      return n ? [{ n, kind: e.kind }] : [];
    });
  const lanes: [string, string, FlowItem[]][] = [
    ["in", t("flow.incoming"), connected(incoming, "source")],
    ["me", t("flow.current"), [{ n: { id: note.id, title: note.title } }]],
    ["out", t("flow.outgoing"), connected(outgoing, "target")],
  ];
  return (
    <div
      ref={root}
      className={"flow " + (big ? "big" : "mini")}
      aria-label={t("flow.graphAriaLabel")}
    >
      <svg aria-hidden="true">
        {paths.map((p, i) => (
          <path key={i} d={p.d} className={p.kind} />
        ))}
      </svg>
      {lanes.map(([lane, label, items]) => (
        <div key={lane} className={"lane " + lane}>
          {big && <h2>{label}</h2>}
          {items.map(({ n, kind }, i) => (
            <button
              key={n.id + ":" + kind + ":" + i}
              data-kind={kind}
              data-note-id={n.id}
              className={
                "node " + (lane === "me" ? "me" : "") + (kind === "automatic" ? " auto" : "")
              }
              onClick={() => onOpen(n.id)}
              onKeyDown={(e) => {
                if (isComposing(e)) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const nodes = [
                    ...(e.currentTarget
                      .closest(".flow")
                      ?.querySelectorAll<HTMLButtonElement>(".node") || []),
                  ];
                  nodes[
                    (nodes.indexOf(e.currentTarget) +
                      (e.key === "ArrowDown" ? 1 : nodes.length - 1)) %
                      nodes.length
                  ]?.focus();
                }
              }}
            >
              {kind === "automatic" && <Icon name="auto" />}
              {n.title}
            </button>
          ))}
          {!items.length && <p className="none">{t("flow.noneYet")}</p>}
        </div>
      ))}
    </div>
  );
}
function readShareTokenFromLocation(): string | null {
  try {
    const match = location.pathname.match(/^\/s\/([A-Za-z0-9_-]{16,128})\/?$/);
    if (match) return match[1];
    const query = new URLSearchParams(location.search).get("share");
    return query && /^[A-Za-z0-9_-]{16,128}$/.test(query) ? query : null;
  } catch {
    return null;
  }
}
function scrollToHeadingInBlocks(target: { index?: number; text?: string; anchor?: string }) {
  const headingsEl = [
    ...document.querySelectorAll<HTMLElement>(
      "#blocks h1, #blocks h2, #blocks h3, #blocks h4, #blocks h5, #blocks h6, .m3-preview h1, .m3-preview h2, .m3-preview h3, .m3-preview h4, .m3-preview h5, .m3-preview h6",
    ),
  ];
  if (!headingsEl.length) return false;
  let match: HTMLElement | undefined;
  if (typeof target.index === "number" && headingsEl[target.index]) {
    match = headingsEl[target.index];
  } else if (target.text) {
    const needle = target.text.trim().toLowerCase();
    match = headingsEl.find((el) => (el.textContent || "").trim().toLowerCase() === needle);
  } else if (target.anchor) {
    const slug = (s: string) =>
      s
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-");
    const needle = target.anchor.replace(/^#/, "").toLowerCase();
    match = headingsEl.find((el) => slug(el.textContent || "") === needle);
  }
  if (match) {
    match.scrollIntoView({ behavior: "smooth", block: "center" });
    return true;
  }
  return false;
}
export function App({ createClient }: { createClient: ClientFactory }) {
  const { t, i18n } = useTranslation();
  const lang = currentLanguage();
  const formatError = (error: unknown) => errorMessage(error, (key) => t(key));
  const [editor, dispatch] = useReducer(editorReducer, initialEditorState),
    { note, raw, dirty, conflict } = editor;
  const setNote = (value: Update<EditorDocument | null>) => dispatch({ field: "note", value }),
    setRawState = (value: Update<string>) => dispatch({ field: "raw", value }),
    setDirty = (value: Update<boolean>) => dispatch({ field: "dirty", value }),
    setConflict = (value: Update<boolean>) => dispatch({ field: "conflict", value });
  const [csrf, setCsrf] = useState<string | null>(null),
    [setupEnabled, setSetupEnabled] = useState<boolean | null>(null),
    [signupEnabled, setSignupEnabled] = useState(false),
    [authMode, setAuthMode] = useState<"login" | "signup">("login"),
    [user, setUser] = useState<UserProfile | null>(null),
    [workspaceId, setWorkspaceId] = useState<string | null>(() => {
      try {
        const paramWs = new URLSearchParams(location.search).get("workspace");
        if (paramWs) return paramWs;
        return localStorage.getItem("graphstead-workspace") || null;
      } catch {
        return null;
      }
    }),
    [activeShareToken, setActiveShareToken] = useState<string | null>(() =>
      readShareTokenFromLocation(),
    ),
    [pendingInviteToken, setPendingInviteToken] = useState<string | null>(null),
    [workspaceRole, setWorkspaceRole] = useState<"owner" | "editor" | "viewer" | null>(null),
    [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]),
    [sharedNotes, setSharedNotes] = useState<SharedNoteSummary[]>([]),
    [sharedClosed, setSharedClosed] = useState(true),
    [shareOpen, setShareOpen] = useState(false),
    [shareDefaultTab, setShareDefaultTab] = useState<"note" | "workspace">("note"),
    [moveTarget, setMoveTarget] = useState<NoteSummary | null>(null),
    [draggedNoteId, setDraggedNoteId] = useState<string | null>(null),
    [dropTargetId, setDropTargetId] = useState<string | "__root__" | null>(null),
    [filterOpen, setFilterOpen] = useState(false),
    [wikiLinkOpen, setWikiLinkOpen] = useState(false),
    [installedPlugins, setInstalledPlugins] = useState<InstalledPlugin[]>([]),
    [paletteOpen, setPaletteOpen] = useState(false),
    [paletteMode, setPaletteMode] = useState<"commands" | "switcher">("commands"),
    [marketplaceOpen, setMarketplaceOpen] = useState(false),
    [focusMode, setFocusMode] = useState(false),
    [navHistory, setNavHistory] = useState<{ stack: string[]; index: number }>({
      stack: [],
      index: -1,
    }),
    [unlinkedMentions, setUnlinkedMentions] = useState<Citation[]>([]),
    [openTabs, setOpenTabs] = useState<{ id: string; title: string; icon?: string }[]>([]),
    [databases, setDatabases] = useState<DatabaseSummary[]>([]),
    [activeDatabase, setActiveDatabase] = useState<DatabaseDetail | null>(null),
    [createDbOpen, setCreateDbOpen] = useState(false),
    [agentTrigger, setAgentTrigger] = useState<{
      seq: number;
      action: AgentActionType;
      prompt?: string;
    } | null>(null),
    [settingsTab, setSettingsTab] = useState<
      "general" | "organization" | "agent" | "mcp" | "admin"
    >("general"),
    [pageFont, setPageFont] = useState<"sans" | "serif" | "mono">(() => {
      try {
        const saved = localStorage.getItem("graphstead-font");
        return saved === "serif" || saved === "mono" ? saved : "sans";
      } catch {
        return "sans";
      }
    }),
    [smallText, setSmallText] = useState<boolean>(() => {
      try {
        return localStorage.getItem("graphstead-small-text") === "true";
      } catch {
        return false;
      }
    }),
    [fullWidth, setFullWidth] = useState<boolean>(() => {
      try {
        return localStorage.getItem("graphstead-full-width") === "true";
      } catch {
        return false;
      }
    }),
    [authBusy, setAuthBusy] = useState(false),
    [loginError, setLoginError] = useState(""),
    [notes, setNotes] = useState<NoteSummary[]>([]),
    [saving, setSaving] = useState(false),
    [view, setView] = useState("doc"),
    [graph, setGraph] = useState<Graph>({ nodes: [], edges: [] }),
    [backlinks, setBacklinks] = useState<Backlink[]>([]),
    [annotations, setAnnotations] = useState<Annotations | null>(null),
    [policy, setPolicy] = useState<Policy>({ enabled: false, rev: 1 }),
    [jev, setJev] = useState<JevPolicy | null>(null),
    [status, setStatus] = useState<Status | null>(null),
    [filter, setFilter] = useState(""),
    [closedPages, setClosedPages] = useState(new Set<string>()),
    [manualTags, setManualTags] = useState(""),
    [manualCategory, setManualCategory] = useState(""),
    [sideClosed, setSideClosed] = useState(false),
    [sideWidth, setSideWidth] = useState(268),
    [contextWidth, setContextWidth] = useState(300),
    [pinned, setPinned] = useState(new Set<string>()),
    [pinsClosed, setPinsClosed] = useState(true),
    [contextClosed, setContextClosed] = useState(true),
    [drawer, setDrawer] = useState(false),
    [sheet, setSheet] = useState(false),
    [searchOpen, setSearchOpen] = useState(false),
    [agentSettingsVersion, setAgentSettingsVersion] = useState(0),
    [settingsOpen, setSettingsOpen] = useState(false),
    [query, setQuery] = useState(""),
    [searchMode, setSearchMode] = useState<SearchMode>("hybrid"),
    [searchRequest, setSearchRequest] = useState(0),
    [mode, setMode] = useState("block"),
    [preview, setPreview] = useState(""),
    [contextTab, setContextTab] = useState("agent"),
    [section, setSection] = useState(""),
    [toast, setToast] = useState(""),
    [theme, setTheme] = useState(
      () =>
        localStorage.getItem("wiki-theme") ||
        (matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light"),
    );
  const state = useRef<{
      note: EditorDocument | null;
      raw: string;
      dirty: boolean;
    }>({ note: null, raw: "", dirty: false }),
    deepHandled = useRef(false),
    jump = useRef<string | null>(null),
    toastTimer = useRef<number | undefined>(undefined),
    history = useRef(emptyHistory()),
    titleFocus = useRef(false),
    csrfRef = useRef(csrf),
    workspaceIdRef = useRef(workspaceId),
    contextEpoch = useRef(0),
    clearEpoch = useRef(0),
    source = useRef<HTMLTextAreaElement>(null),
    modeRef = useRef(mode),
    pendingToc = useRef<{
      id: string | null | undefined;
      epoch: number;
      start: number;
      end: number;
      button: HTMLElement;
    } | null>(null);
  csrfRef.current = csrf;
  workspaceIdRef.current = workspaceId;
  state.current = { note, raw, dirty };
  modeRef.current = mode;
  function notify(text: string) {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 6000);
  }
  const client = useRef<WikiClient | null>(null);
  if (!client.current)
    client.current = createClient({
      getCsrf: () => csrfRef.current,
      getWorkspaceId: () => workspaceIdRef.current,
      onUnauthorized: () => {
        setCsrf(null);
        setUser(null);
        clearContext();
      },
    });
  const api = client.current;
  const agentChat = useAgentChat();
  const [continuous, setContinuous] = useState(() => {
    try {
      return localStorage.getItem("graphstead-continuous") === "true";
    } catch {
      return false;
    }
  });
  const Blocks = continuous ? ContinuousBlocks : RowBlocks;
  const [compactSettings, setCompactSettings] = useState(
    () => matchMedia("(max-width: 699px)").matches,
  );
  const previousView = useRef("doc");
  const [preset, setPreset] = useThemePreset();
  const service = createWorkspaceService(api);
  function safe<Args extends unknown[]>(fn: (...args: Args) => unknown) {
    return (...args: Args) =>
      Promise.resolve()
        .then(() => fn(...args))
        .catch((e) => notify(formatError(e)));
  }
  function clearContext() {
    agentChat.reset();
    setAgentTrigger(null);
    previousView.current = "doc";
    setPinned(new Set());
    setClosedPages(new Set());
    contextEpoch.current++;
    clearEpoch.current++;
    pendingToc.current = null;
    setPreview("");
    setMode("block");
    setSearchOpen(false);
    state.current = { note: null, raw: "", dirty: false };
    setNote(null);
    setRawState("");
    setDirty(false);
    setConflict(false);
    setNotes([]);
    setGraph({ nodes: [], edges: [] });
    setBacklinks([]);
    setUnlinkedMentions([]);
    setOpenTabs([]);
    setDatabases([]);
    setActiveDatabase(null);
    setNavHistory({ stack: [], index: -1 });
    setAnnotations(null);
    setStatus(null);
    setPolicy({ enabled: false, rev: 1 });
    setJev(null);
    setSection("");
    setView("doc");
    jump.current = null;
    history.current = emptyHistory();
  }
  async function refresh() {
    // Navigation must not discard the shared list; only a cleared context may.
    const epoch = clearEpoch.current;
    const [{ notes, status, policy, jev }, wsList, sharedList, pluginList, dbList] =
      await Promise.all([
        service.refresh(),
        api("/workspaces").catch(() => [] as WorkspaceSummary[]),
        api("/shared-notes").catch(() => [] as SharedNoteSummary[]),
        api<InstalledPlugin[]>("/plugins/installed").catch(() => [] as InstalledPlugin[]),
        api<DatabaseSummary[]>("/databases").catch(() => [] as DatabaseSummary[]),
      ]);
    if (epoch !== clearEpoch.current) return;
    setNotes(notes);
    setStatus(status);
    setPolicy(policy);
    setJev(jev);
    setWorkspaces(wsList);
    setSharedNotes(sharedList);
    setInstalledPlugins(pluginList);
    setDatabases(dbList);
    const active = wsList.find((w) => w.id === workspaceIdRef.current) ?? wsList[0];
    if (active) {
      if (workspaceIdRef.current !== active.id) {
        workspaceIdRef.current = active.id;
        setWorkspaceId(active.id);
        try {
          localStorage.setItem("graphstead-workspace", active.id);
        } catch {}
      }
      setWorkspaceRole(active.role);
    }
    if (sharedList.length > 0) setSharedClosed(false);
  }
  async function switchWorkspace(nextId: string) {
    if (!nextId || nextId === workspaceIdRef.current) return;
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm(t("dialogs.discardBeforeNavigate"))
    )
      return;
    workspaceIdRef.current = nextId;
    setWorkspaceId(nextId);
    try {
      localStorage.setItem("graphstead-workspace", nextId);
    } catch {}
    const nextWs = workspaces.find((w) => w.id === nextId);
    setWorkspaceRole(nextWs?.role ?? null);
    setFilter("");
    setFilterOpen(false);
    clearContext();
    await refresh();
  }
  async function createNewWorkspace(wsName: string) {
    const trimmed = wsName.trim();
    if (!trimmed) return;
    const created = await api<{ id: string; name: string }>("/workspaces", {
      method: "POST",
      body: { name: trimmed },
    });
    workspaceIdRef.current = created.id;
    setWorkspaceId(created.id);
    try {
      localStorage.setItem("graphstead-workspace", created.id);
    } catch {}
    setWorkspaceRole("owner");
    setFilter("");
    setFilterOpen(false);
    clearContext();
    await refresh();
    notify(t("share.workspaceCreated"));
  }
  async function moveNote(noteId: string, parentId: string | null) {
    if (workspaceRole !== "owner") return;
    if (!canReparent(notes, noteId, parentId)) return;
    await api(`/notes/${noteId}/parent`, {
      method: "PUT",
      body: { parent_id: parentId },
    });
    if (parentId) {
      setClosedPages((prev) => {
        const next = new Set(prev);
        next.delete(parentId);
        return next;
      });
    }
    if (note?.id === noteId) {
      setNote((current) => (current ? { ...current, parent_id: parentId } : current));
    }
    await refresh();
    notify(t("pageActions.movedPageToast"));
  }
  function openShareModal(preferredTab: "note" | "workspace") {
    setShareDefaultTab(preferredTab);
    setShareOpen(true);
  }
  async function copyPageDeepLink(targetNoteId?: string | null) {
    const params = new URLSearchParams();
    if (workspaceIdRef.current) params.set("workspace", workspaceIdRef.current);
    if (targetNoteId) params.set("note", targetNoteId);
    const qs = params.toString();
    await navigator.clipboard.writeText(`${window.location.origin}/${qs ? `?${qs}` : ""}`);
    notify(t("share.linkCopied"));
  }
  function clearShareUrlFromAddressBar() {
    try {
      if (
        location.pathname.startsWith("/s/") ||
        new URLSearchParams(location.search).has("share")
      ) {
        window.history.replaceState(null, "", "/");
      }
    } catch {}
  }
  async function acceptShareInviteToken(token: string) {
    const accepted = await api<AcceptShareResponse>(`/share/${encodeURIComponent(token)}/accept`, {
      method: "POST",
    });
    setActiveShareToken(null);
    setPendingInviteToken(null);
    clearShareUrlFromAddressBar();
    if (accepted.scope_type === "workspace") {
      workspaceIdRef.current = accepted.workspace_id;
      setWorkspaceId(accepted.workspace_id);
      try {
        localStorage.setItem("graphstead-workspace", accepted.workspace_id);
      } catch {}
    }
    await refresh();
    if (accepted.note_id) {
      await openNote(accepted.note_id);
    }
    notify(t("share.inviteAcceptedToast"));
  }
  async function updateMeta(patch: { icon?: string; cover?: string }) {
    if (!note) return;
    setNote((current) => (current ? { ...current, ...patch } : current));
    if (!note.id) {
      setDirty(true);
      return;
    }
    const saved = await api<{ id: string; icon: string; cover: string }>(`/notes/${note.id}/meta`, {
      method: "PUT",
      body: patch,
    });
    setNote((current) =>
      current && current.id === saved.id
        ? { ...current, icon: saved.icon, cover: saved.cover }
        : current,
    );
    setNotes((list) =>
      list.map((item) =>
        item.id === saved.id ? { ...item, icon: saved.icon, cover: saved.cover } : item,
      ),
    );
  }
  async function duplicatePage(targetId: string) {
    const res = await api<{ id: string }>(`/notes/${targetId}/duplicate`, {
      method: "POST",
      body: { suffix: t("editor.conflictCopySuffix") },
    });
    await refresh();
    await openNote(res.id);
    notify(t("notion.duplicatedToast"));
  }
  function insertWikiLinkToNote(target: NoteSummary) {
    const link = `[[id:${target.id}|${target.title.replace(/[\\[\]]/g, "")}]]`;
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    const eol = MD.eol(current);
    const sep = !current ? "" : current.endsWith(eol) ? "" : eol;
    setRaw(current + sep + link);
    notify(t("notion.wikiLinkInserted"));
  }
  async function copyPageRagContext() {
    if (!note) return;
    const body = window.wikiFlushBlock?.() ?? raw;
    const meta = [
      `# ${note.title || t("editor.untitledPlaceholder")}`,
      note.id ? `> Source: \`id:${note.id}\` · Revision: v${note.rev}` : "",
      "",
      body,
    ]
      .filter((line, idx) => idx !== 1 || line !== "")
      .join("\n");
    await navigator.clipboard.writeText(meta);
    notify(t("rag.pageContextCopied"));
  }
  function openCommandSearch(value = "", valueMode: SearchMode = "hybrid") {
    setQuery(value);
    setSearchMode(valueMode);
    setSearchRequest((n) => n + 1);
    setSearchOpen(true);
  }
  async function validateSearchContext(signal?: AbortSignal) {
    const epoch = contextEpoch.current,
      wid = workspaceIdRef.current,
      id = state.current.note?.id;
    if (!wid) return false;
    if (id) await api<Note>("/notes/" + id, { signal });
    const current = await api<WorkspaceSummary[]>("/workspaces", { signal });
    if (
      epoch !== contextEpoch.current ||
      wid !== workspaceIdRef.current ||
      id !== state.current.note?.id
    )
      return false;
    if (!current.some((item) => item.id === wid)) {
      clearContext();
      return false;
    }
    return true;
  }
  function changeMode(value: string) {
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    if (current !== state.current.raw) setRaw(current);
    setMode(value);
  }
  function focusTocSelection(): boolean {
    const pending = pendingToc.current;
    if (!pending) return false;
    if (
      state.current.note?.id !== pending.id ||
      contextEpoch.current !== pending.epoch ||
      modeRef.current !== "source" ||
      document.querySelector('[role="dialog"][data-state="open"]')
    ) {
      pendingToc.current = null;
      return false;
    }
    const active = document.activeElement;
    if (active !== document.body && active !== pending.button) {
      pendingToc.current = null;
      return false;
    }
    if (!source.current) {
      requestAnimationFrame(focusTocSelection);
      return true;
    }
    pendingToc.current = null;
    source.current.focus();
    source.current.setSelectionRange(pending.start, pending.end);
    return true;
  }
  useEffect(() => {
    if (!csrf || !note || mode === "block") return;
    let cancelled = false;
    const epoch = contextEpoch.current;
    api<{ html: string }>("/preview", { method: "POST", body: { body: raw } })
      .then((result) => {
        if (!cancelled && epoch === contextEpoch.current) setPreview(result.html);
      })
      .catch((error) => {
        if (!cancelled) notify(formatError(error));
      });
    return () => {
      cancelled = true;
    };
  }, [raw, note?.id, csrf, mode]);
  useEffect(() => {
    if (!jump.current || mode === "block") return;
    const epoch = contextEpoch.current,
      id = note?.id,
      anchor = jump.current;
    const frame = requestAnimationFrame(() => {
      if (
        epoch !== contextEpoch.current ||
        id !== state.current.note?.id ||
        document.querySelector('[role="dialog"][data-state="open"]')
      )
        return;
      if (mode === "source") {
        const active = document.activeElement;
        if (active !== document.body && active !== document.getElementById("main")) {
          jump.current = null;
          return;
        }
        const slug = (text: string) =>
          text
            .trim()
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s-]/gu, "")
            .replace(/\s+/g, "-");
        const heading = MD.parse(raw).find(
          (block) =>
            /^h[1-6]$/.test(block.type) &&
            slug(MD.plain(raw.slice(block.start, block.end))) ===
              anchor.replace(/^#/, "").toLowerCase(),
        );
        if (heading && source.current) {
          source.current.focus();
          source.current.setSelectionRange(
            raw.slice(0, heading.start).replace(/\r\n?/g, "\n").length,
            raw.slice(0, heading.end).replace(/\r\n?/g, "\n").length,
          );
          jump.current = null;
        }
      } else if (preview && scrollToHeadingInBlocks({ anchor })) jump.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [mode, preview, note?.id]);
  useEffect(() => {
    api("/setup/status")
      .then((s) => {
        setSetupEnabled(s.enabled);
        setSignupEnabled(Boolean(s.signup_enabled));
      })
      .catch(() => setLoginError(t("auth.statusError")));
    api("/session")
      .then((s) => {
        setCsrf(s.csrf);
        csrfRef.current = s.csrf;
        if (s.user) setUser(s.user);
        if (s.workspace_id) {
          workspaceIdRef.current = s.workspace_id;
          setWorkspaceId(s.workspace_id);
        }
        if (s.role !== undefined) setWorkspaceRole(s.role);
        refresh();
      })
      .catch(() => {});
    return () => {
      clearTimeout(toastTimer.current);
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("wiki-theme", theme);
  }, [theme]);
  useEffect(() => {
    try {
      localStorage.setItem("graphstead-font", pageFont);
      localStorage.setItem("graphstead-small-text", String(smallText));
      localStorage.setItem("graphstead-continuous", String(continuous));
      localStorage.setItem("graphstead-full-width", String(fullWidth));
    } catch {}
  }, [pageFont, smallText, fullWidth, continuous]);
  useEffect(() => {
    if (!csrf) return;
    const validate = async () => {
      if (document.hidden) return;
      const epoch = contextEpoch.current;
      const id = state.current.note?.id;
      try {
        const [status, notes] = await Promise.all([api("/status"), api("/notes")]);
        const detail = id
          ? await Promise.all([
              api<Note>("/notes/" + id),
              api("/graph"),
              api<Backlink[]>("/backlinks/" + id),
              api<Annotations>("/notes/" + id + "/annotations"),
            ])
          : null;
        if (epoch !== contextEpoch.current) return;
        setStatus(status);
        setNotes(notes);
        if (detail) {
          setGraph(detail[1]);
          setBacklinks(detail[2]);
          setAnnotations(detail[3]);
        }
      } catch (error) {
        if (epoch === contextEpoch.current && accessFailure(error)) clearContext();
      }
    };
    const interval = setInterval(validate, 15000);
    window.addEventListener("focus", validate);
    document.addEventListener("visibilitychange", validate);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", validate);
      document.removeEventListener("visibilitychange", validate);
    };
  }, [csrf]);
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  function setRaw(
    next: string,
    {
      record = true,
    }: {
      record?: boolean;
    } = {},
  ) {
    if (next === state.current.raw) return;
    if (record) {
      recordEdit(history.current, state.current.raw);
    }
    setRawState(next);
    setDirty(true);
    setConflict(false);
  }
  async function openNote(
    id: string,
    {
      anchor,
      revision,
      fromHistory = false,
    }: {
      anchor?: string | null;
      revision?: number;
      fromHistory?: boolean;
    } = {},
  ) {
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm(t("dialogs.discardBeforeNavigate"))
    )
      return;
    const epoch = ++contextEpoch.current;
    try {
      const [n, g, b, a] = await Promise.all([
        api<Note>("/notes/" + id),
        api("/graph"),
        api<Backlink[]>("/backlinks/" + id),
        api<Annotations>("/notes/" + id + "/annotations"),
      ]);
      if (epoch !== contextEpoch.current) return;
      setPreview("");
      setNote(n);
      setOpenTabs((prev) => {
        const idx = prev.findIndex((item) => item.id === n.id);
        const entry = { id: n.id, title: n.title, icon: n.icon };
        if (idx >= 0) return prev.map((item, i) => (i === idx ? entry : item));
        return [...prev.slice(-11), entry];
      });
      setClosedPages((previous) => {
        const next = new Set(previous),
          seen = new Set<string>();
        const byId = new Map(notes.map((summary) => [summary.id, summary]));
        let parent = byId.get(id)?.parent_id;
        while (parent && !seen.has(parent)) {
          seen.add(parent);
          next.delete(parent);
          parent = byId.get(parent)?.parent_id;
        }
        return next;
      });
      setRawState(n.body);
      setDirty(false);
      setConflict(false);
      history.current = emptyHistory();
      setSection("");
      setAnnotations(a);
      setBacklinks(b);
      setGraph(g);
      if (!fromHistory) {
        setNavHistory((prev) => {
          if (prev.stack[prev.index] === n.id) return prev;
          const sliced = prev.stack.slice(0, prev.index + 1);
          sliced.push(n.id);
          const trimmed = sliced.slice(-40);
          return { stack: trimmed, index: trimmed.length - 1 };
        });
      }
      setView("doc");
      setDrawer(false);
      setSearchOpen(false);
      setSheet(false);
      if (revision && n.rev !== revision) notify(t("toasts.openedLatestAfterReindex"));
      if (anchor) {
        jump.current = anchor;
        setTimeout(() => {
          if (jump.current && scrollToHeadingInBlocks({ anchor: jump.current })) {
            jump.current = null;
          }
        }, 160);
      } else
        requestAnimationFrame(() => {
          const main = document.getElementById("main"),
            active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            main?.contains(active) &&
            active.closest("#blocks,.source-live")
          )
            return;
          resetNoteScroll(
            document.getElementById("main"),
            { noteId: n.id, epoch },
            { noteId: state.current.note?.id ?? null, epoch: contextEpoch.current },
          );
        });
      document.getElementById("main")?.focus();
    } catch (error) {
      if (epoch === contextEpoch.current && losesContext(error, id, state.current.note?.id))
        clearContext();
      throw error;
    }
  }
  async function resolveLink(target: string, anchor: string | null, canCreate = false) {
    const epoch = contextEpoch.current;
    try {
      const resolved = await api<{ id: string | null }>(
        "/resolve-note?target=" + encodeURIComponent(target),
      );
      if (epoch !== contextEpoch.current) return;
      if (!resolved.id) {
        const reason = unresolvedTitle(target, notes);
        if (reason === "ambiguous") notify(t("toasts.ambiguousTitle"));
        else if (reason === "unavailable" || !canCreate) notify(t("toasts.cannotOpenNote"));
        else if (startNote(target)) notify(t("toasts.preparedNewNote"));
        return;
      }
      await openNote(resolved.id, { anchor });
    } catch (error) {
      if (epoch === contextEpoch.current && accessFailure(error)) clearContext();
      throw error;
    }
  }
  function forgetUnavailableNote(id: string) {
    if (state.current.note?.id === id) {
      clearContext();
      return;
    }
    setNotes((items) => items.filter((item) => item.id !== id));
    setOpenTabs((items) => items.filter((item) => item.id !== id));
    setGraph((value) => ({
      ...value,
      nodes: value.nodes.filter((item) => item.id !== id),
      edges: value.edges.filter((edge) => edge.source !== id && edge.target !== id),
    }));
    setBacklinks((items) => items.filter((item) => item.id !== id));
    setUnlinkedMentions((items) => items.filter((item) => item.id !== id));
  }
  async function openInspectedNote(
    id: string,
    options: { anchor?: string | null; revision?: number } = {},
  ) {
    try {
      await openNote(id, options);
    } catch (error) {
      if (accessFailure(error)) forgetUnavailableNote(id);
      throw error;
    }
  }
  async function save() {
    const s = state.current,
      flushed = window.wikiFlushBlock?.() ?? s.raw;
    if (!s.note) return;
    if (!s.note.title.trim()) throw new Error(t("errors.enterTitle"));
    if (!s.dirty && s.note.id && flushed === s.raw) {
      notify(t("toasts.alreadySaved"));
      return;
    }
    setSaving(true);
    try {
      const sent = {
        title: s.note.title,
        body: flushed,
        ...(s.note.id ? { rev: s.note.rev } : {}),
      };
      const saved = await service.save(s.note, flushed);
      setNote((current) =>
        current
          ? {
              ...current,
              id: saved.id,
              rev: saved.rev,
              indexed: saved.indexed,
              updated: saved.updated,
              body: saved.body,
            }
          : current,
      );
      if (!s.note.id && (s.note.icon || s.note.cover)) {
        await api(`/notes/${saved.id}/meta`, {
          method: "PUT",
          body: { icon: s.note.icon, cover: s.note.cover },
        });
      }
      if (canClearDirty(state.current, sent)) setDirty(false);
      setConflict(false);
      await refresh();
      setGraph(await api("/graph"));
      setBacklinks(await api<Backlink[]>("/backlinks/" + saved.id));
      setAnnotations(await api<Annotations>("/notes/" + saved.id + "/annotations"));
      notify(t("toasts.savedBackgroundIndex"));
    } catch (e) {
      if (e instanceof Error && "status" in e && e.status === 409) setConflict(true);
      throw e;
    } finally {
      setSaving(false);
    }
  }
  function followLink(e: React.MouseEvent<HTMLElement>) {
    const a = (e.target as HTMLElement).closest("a[href]");
    if (!a) return;
    const action = linkAction(a.getAttribute("href") || "", location.href);
    if (!action) return;
    e.preventDefault();
    if (action.kind === "unavailable") notify(t("toasts.cannotOpenNote"));
    else
      safe(() =>
        action.kind === "note"
          ? openNote(action.id, { anchor: action.anchor })
          : resolveLink(action.title, action.anchor, true),
      )();
  }
  /** Replace the editor with an unsaved note; false when the user keeps edits. */
  function startNote(title: string, parentId: string | null = null) {
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if ((state.current.dirty || flushed !== previousRaw) && !confirm(t("dialogs.discardBeforeNew")))
      return false;
    contextEpoch.current++;
    setNote({ id: null, parent_id: parentId, title, rev: 0, indexed: 0 });
    setRawState("");
    setDirty(!!title);
    setConflict(false);
    setAnnotations(null);
    setBacklinks([]);
    setGraph({ nodes: [], edges: [] });
    history.current = emptyHistory();
    setView("doc");
    setDrawer(false);
    if (parentId) {
      setClosedPages((previous) => {
        const next = new Set(previous);
        next.delete(parentId);
        return next;
      });
    }
    setTimeout(() => document.getElementById("note-title")?.focus(), 0);
    return true;
  }
  function create() {
    startNote("");
  }
  function createSubpage(parentId: string) {
    startNote("", parentId);
  }
  function undo(direction: "undo" | "redo") {
    const other = direction === "undo" ? "redo" : "undo",
      h = history.current;
    if (!h[direction].length) return;
    h[other].push(raw);
    setRaw(h[direction].pop()!, { record: false });
  }
  async function toggleLocal(value: boolean) {
    setPolicy(
      await api("/organization/settings", {
        method: "POST",
        body: { enabled: value, rev: policy.rev },
      }),
    );
    if (note?.id) setAnnotations(await api<Annotations>("/notes/" + note.id + "/annotations"));
    notify(value ? t("toasts.autoOrgEnabled") : t("toasts.autoOrgDisabled"));
  }
  async function undoDerived(kind: string, value: string) {
    if (!note?.id || !annotations) return;
    const m = annotations.manual,
      s = {
        ...m.suppressions,
        [kind]: [...new Set([...(m.suppressions[kind] || []), value])],
      };
    setAnnotations(
      await api<Annotations>("/notes/" + note.id + "/annotations", {
        method: "PUT",
        body: { ...m, suppressions: s },
      }),
    );
    notify(t("toasts.undoRemembered"));
  }
  async function override(kind?: "tags" | "categories", value?: string) {
    if (!note?.id || !annotations) return;
    if (kind && value) {
      setAnnotations(
        await api<Annotations>("/notes/" + note.id + "/annotations", {
          method: "PUT",
          body: {
            ...annotations.manual,
            [kind]: [...new Set([...annotations.manual[kind], value])],
          },
        }),
      );
      notify(t("toasts.manualInfoPreserved"));
      return;
    }
    if (!note?.id || !annotations) return;
    let tags = prompt(t("dialogs.promptManualTags"), annotations.manual.tags.join(", "));
    if (tags === null) return;
    setAnnotations(
      await api<Annotations>("/notes/" + note.id + "/annotations", {
        method: "PUT",
        body: {
          ...annotations.manual,
          tags: tags
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        },
      }),
    );
    notify(t("toasts.manualTagsPreserved"));
  }
  async function upload(file?: File) {
    if (!file) return;
    let fd = new FormData();
    fd.append("file", file);
    const r = await api("/import", { method: "POST", body: fd });
    await refresh();
    notify(t("toasts.importedCount", { count: r.created.length }));
    if (r.created.length === 1) await openNote(r.created[0]);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isComposing(e)) return;
      if (!csrf) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openCommandSearch();
      }
      if (mod && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPaletteMode("commands");
        setPaletteOpen(true);
      }
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        setPaletteMode("switcher");
        setPaletteOpen(true);
      }
      if (mod && e.key.toLowerCase() === "g") {
        e.preventDefault();
        void api("/graph")
          .then((g) => setGraph(g))
          .catch(() => {});
        setView((v) => (v === "graph" ? "doc" : "graph"));
      }
      if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (view === "agent") {
          dockAgent();
          return;
        }
        setFocusMode(false);
        setContextTab("agent");
        if (matchMedia("(max-width:699px)").matches) setSheet((prev) => !prev);
        else setContextClosed((prev) => (contextTab === "agent" ? !prev : false));
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFocusMode((prev) => !prev);
      }
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        safe(save)();
      }
      if (
        mod &&
        e.key.toLowerCase() === "z" &&
        (e.target as HTMLElement | null)?.tagName !== "INPUT" &&
        (e.target as HTMLElement | null)?.tagName !== "TEXTAREA" &&
        (e.target as HTMLElement | null)?.id !== "note-title" &&
        !(e.target as HTMLElement | null)?.isContentEditable
      ) {
        e.preventDefault();
        undo(e.shiftKey ? "redo" : "undo");
      }
      if (e.key === "F6") {
        e.preventDefault();
        const panes = ["side", "main", "context"]
          .map((id) => document.getElementById(id))
          .filter((n): n is HTMLElement => !!n && !!n.offsetWidth);
        let i = panes.findIndex((p) => p.contains(document.activeElement));
        panes[(i + (e.shiftKey ? panes.length - 1 : 1)) % panes.length]
          ?.querySelector<HTMLElement>('button,input,[tabindex="0"]')
          ?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [csrf, note, raw, dirty, searchOpen, policy, annotations, contextTab, view, compactSettings]);
  useEffect(() => {
    if (!csrf || deepHandled.current || activeShareToken) return;
    const params = new URLSearchParams(location.search);
    const paramWs = params.get("workspace");
    const id = params.get("note");
    const title = params.get("title");
    const paramView = params.get("view");
    deepHandled.current = true;
    const run = async () => {
      if (paramWs && paramWs !== workspaceIdRef.current) {
        workspaceIdRef.current = paramWs;
        setWorkspaceId(paramWs);
        await refresh();
      }
      if (id) {
        await openNote(id, {
          anchor: params.get("anchor"),
          revision: Number(params.get("rev")) || undefined,
        });
      } else if (title) {
        await resolveLink(title, params.get("anchor"));
      } else if (paramView === "design") {
        setView("design");
      }
    };
    if (paramWs || id || title || paramView === "design") safe(run)();
  }, [csrf, activeShareToken]);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () =>
      document.documentElement.style.setProperty(
        "--keyboard-offset",
        Math.max(0, innerHeight - vv.height - vv.offsetTop) + "px",
      );
    vv.addEventListener("resize", update);
    update();
    return () => vv.removeEventListener("resize", update);
  }, []);
  useEffect(() => {
    if (settingsOpen) {
      setManualTags(annotations?.manual.tags.join(", ") || "");
      setManualCategory(annotations?.manual.categories.join(", ") || "");
    }
  }, [settingsOpen, annotations?.manual.rev]);
  const blocks = MD.parse(raw),
    headings = blocks.filter((b) => /^h\d/.test(b.type)),
    path = (n: NoteSummary | EditorDocument) => {
      const explicitCategory = n.id === note?.id ? annotations?.manual.categories[0] || null : null;
      const titlePrefix = n.title.includes(": ") ? n.title.split(": ", 1)[0] : null;
      if (
        n.notebook &&
        (n.notebook !== "문서" || explicitCategory === "문서" || titlePrefix === "문서")
      ) {
        return n.notebook;
      }
      return explicitCategory || titlePrefix || t("sidebar.defaultNotebook");
    };
  const userPath = (n: NoteSummary | EditorDocument) =>
    !!(
      (n.notebook && n.notebook !== "문서") ||
      (n.id === note?.id && annotations?.manual.categories[0]) ||
      n.title.includes(": ")
    );
  const shortcutPrefix = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
  useEffect(() => {
    const media = matchMedia("(max-width: 699px)");
    const sync = () => setCompactSettings(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  const activeWorkspace = workspaces.find((w) => w.id === workspaceId) ?? workspaces[0] ?? null;
  const activeWorkspaceName = activeWorkspace?.name || t("sidebar.workspaceRoot");
  const canEditWorkspace = workspaceRole === "owner" || workspaceRole === "editor";
  const rows = useMemo(() => pageRows(notes, filter, closedPages), [notes, filter, closedPages]);
  const visibleNotes = useMemo(
    () => new Map(notes.map((summary) => [summary.id, summary])),
    [notes],
  );
  const ancestorNotes: NoteSummary[] = [],
    visitedParents = new Set<string>(note?.id ? [note.id] : []);
  let parentCursor = note?.id
    ? (visibleNotes.get(note.id)?.parent_id ?? note.parent_id ?? null)
    : (note?.parent_id ?? null);
  while (parentCursor && !visitedParents.has(parentCursor)) {
    visitedParents.add(parentCursor);
    const summary = visibleNotes.get(parentCursor);
    if (!summary) break;
    ancestorNotes.push(summary);
    parentCursor = summary.parent_id ?? null;
  }
  ancestorNotes.reverse();
  const pinnedNotes = useMemo(() => notes.filter((n) => pinned.has(n.id)), [notes, pinned]);
  const childNotes = useMemo(
    () => (note?.id ? notes.filter((n) => n.parent_id === note.id) : []),
    [notes, note?.id],
  );
  const activePluginMap = useMemo(
    () => new Map(installedPlugins.filter((p) => p.enabled).map((p) => [p.id, p])),
    [installedPlugins],
  );
  const pluginDailyNotes = activePluginMap.get("obsidian-daily-notes");
  const pluginTemplates = activePluginMap.get("obsidian-templates");
  const pluginWordCount = activePluginMap.get("obsidian-word-count");
  const pluginTagExplorer = activePluginMap.get("obsidian-tag-explorer");
  const pluginUnlinkedMentions = activePluginMap.get("obsidian-unlinked-mentions");
  const pluginRandomNote = activePluginMap.get("obsidian-random-note");
  const pluginRagPack = activePluginMap.get("rag-prompt-pack");
  const pluginFocusMode = activePluginMap.get("obsidian-focus-mode");

  // Apply safe custom plugin themeVars to :root and restore cleanly on unmount/change
  useEffect(() => {
    const applied: string[] = [];
    for (const plugin of installedPlugins) {
      if (!plugin.enabled || plugin.source !== "custom" || !plugin.manifest?.themeVars) continue;
      for (const [k, v] of Object.entries(plugin.manifest.themeVars)) {
        document.documentElement.style.setProperty(k, v);
        applied.push(k);
      }
    }
    return () => {
      for (const k of applied) document.documentElement.style.removeProperty(k);
    };
  }, [installedPlugins]);

  // Load workspace graph whenever entering Graph View even without an active note
  useEffect(() => {
    if (!csrf || view !== "graph") return;
    void api("/graph")
      .then((g) => setGraph(g))
      .catch(() => {});
  }, [csrf, view, notes.length]);

  // Unlinked Mentions plugin scanner
  useEffect(() => {
    if (!csrf || !pluginUnlinkedMentions || !note?.id) {
      setUnlinkedMentions([]);
      return;
    }
    const minLen = Number(pluginUnlinkedMentions.settings?.minTitleLength) || 2;
    const title = note.title.trim();
    if (title.length < minLen) {
      setUnlinkedMentions([]);
      return;
    }
    let disposed = false;
    const backlinkIds = new Set(backlinks.map((b) => b.id));
    api<Citation[]>(`/search?q=${encodeURIComponent(title)}&mode=keyword`)
      .then((hits) => {
        if (disposed) return;
        const seen = new Set<string>();
        const filtered = hits.filter((h) => {
          if (h.id === note.id || backlinkIds.has(h.id) || seen.has(h.id)) return false;
          const hay = (h.passage || h.snippet || "").toLowerCase();
          if (!hay.includes(title.toLowerCase())) return false;
          seen.add(h.id);
          return true;
        });
        setUnlinkedMentions(filtered.slice(0, 12));
      })
      .catch(() => {
        if (!disposed) setUnlinkedMentions([]);
      });
    return () => {
      disposed = true;
    };
  }, [csrf, pluginUnlinkedMentions, note?.id, note?.title, backlinks]);

  const markdownStats = useMemo(
    () => countMarkdownStats(raw, Number(pluginWordCount?.settings?.wpm) || 220),
    [raw, pluginWordCount],
  );
  const workspaceTags = useMemo(
    () =>
      collectWorkspaceTags(notes, note?.id, raw, [
        ...(annotations?.manual.tags || []),
        ...(annotations?.derived?.tags || []),
      ]),
    [notes, note?.id, raw, annotations],
  );

  async function reloadInstalledPlugins() {
    const list = await api<InstalledPlugin[]>("/plugins/installed").catch(
      () => [] as InstalledPlugin[],
    );
    setInstalledPlugins(list);
  }

  async function openOrCreateDailyNote() {
    const fmt = String(pluginDailyNotes?.settings?.dateFormat || "YYYY-MM-DD");
    const prefix = String(pluginDailyNotes?.settings?.prefix || "");
    const title = formatDailyTitle(fmt, prefix);
    const existing = notes.find((n) => n.title === title);
    if (existing) {
      await openNote(existing.id);
      return;
    }
    if (!startNote(title)) return;
    const templateBody =
      lang === "ko"
        ? `## 오늘의 목표\n- [ ] \n\n## 메모 & 아이디어\n- \n\n## 회고\n- `
        : `## Today's Focus\n- [ ] \n\n## Notes & Ideas\n- \n\n## Reflection\n- `;
    setRaw(templateBody);
    notify(t("plugins.dailyNoteCreatedToast"));
  }

  async function openRandomNote() {
    const pool = notes.filter((n) => n.id !== note?.id);
    if (!pool.length) {
      notify(t("plugins.noOtherNotesToast"));
      return;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    await openNote(pick.id);
  }

  function insertTemplateBody(name: string, bodyTemplate: string) {
    if (!note) startNote("");
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    const rendered = renderTemplateString(bodyTemplate, {
      title: state.current.note?.title || t("editor.untitledPlaceholder"),
    });
    const eol = MD.eol(current);
    const sep = !current ? "" : current.endsWith(eol + eol) ? "" : eol + eol;
    setRaw(current + sep + rendered);
    notify(t("plugins.templateInsertedToast", { name }));
  }

  async function linkUnlinkedMention(targetNoteId: string) {
    if (!note?.id || !note.title.trim()) return;
    const target = await api<Note>(`/notes/${targetNoteId}`);
    const needle = note.title.trim();
    const idx = target.body.toLowerCase().indexOf(needle.toLowerCase());
    if (idx < 0) return;
    const matched = target.body.slice(idx, idx + needle.length);
    const wikiLink = `[[id:${note.id}|${matched.replace(/[\\[\]]/g, "")}]]`;
    const nextBody = target.body.slice(0, idx) + wikiLink + target.body.slice(idx + needle.length);
    await api(`/notes/${target.id}`, {
      method: "PUT",
      body: { title: target.title, body: nextBody, rev: target.rev },
    });
    const [g, b] = await Promise.all([api("/graph"), api<Backlink[]>(`/backlinks/${note.id}`)]);
    setGraph(g);
    setBacklinks(b);
    setUnlinkedMentions((prev) => prev.filter((item) => item.id !== targetNoteId));
    notify(t("graph.unlinkedLinkedToast", { title: target.title }));
  }

  async function copyRagPrompt(kind: "summarize" | "qa" | "wiki-refactor") {
    if (!note) return;
    const body = window.wikiFlushBlock?.() ?? raw;
    const promptText = buildStructuredRagPrompt(kind, lang, note, body, backlinks);
    await navigator.clipboard.writeText(promptText);
    notify(t("plugins.ragPromptCopied"));
  }

  function openAgentChat() {
    if (view !== "agent") {
      previousView.current = view;
      const flushed = window.wikiFlushBlock?.();
      if (flushed !== undefined && flushed !== state.current.raw) setRaw(flushed);
    }
    setDrawer(false);
    setSheet(false);
    setContextClosed(true);
    setView("agent");
  }

  function dockAgent() {
    setView(previousView.current);
    setFocusMode(false);
    setContextTab("agent");
    if (compactSettings) setSheet(true);
    else setContextClosed(false);
  }

  const designing = view === "design";
  function openDesign() {
    const flushed = window.wikiFlushBlock?.();
    if (flushed !== undefined && flushed !== state.current.raw) setRaw(flushed);
    setView("design");
    setDrawer(false);
    setSheet(false);
  }
  /** Leaving the design view for the page already open must not reload or discard edits. */
  function visit(id: string) {
    if (!designing || id !== note?.id) return openNote(id);
    setView("doc");
    setDrawer(false);
  }

  function triggerAgentAction(action: AgentActionType, promptText?: string) {
    if (agentChat.scope === "chat") agentChat.setScope("note");
    setFocusMode(false);
    setContextTab("agent");
    if (matchMedia("(max-width:699px)").matches) setSheet(true);
    else setContextClosed(false);
    setAgentTrigger((prev) => ({ seq: (prev?.seq || 0) + 1, action, prompt: promptText }));
  }

  const [beginDbRequest] = useState(databaseRequests);
  const currentDb = useRef<string | null>(null);
  currentDb.current = view === "database" ? (activeDatabase?.database.id ?? null) : null;

  async function openDatabase(dbId: string, page = 1, reload = false) {
    if (reload && currentDb.current !== dbId) return;
    const applyResponse = beginDbRequest(dbId, reload);
    const epoch = contextEpoch.current;
    const detail = await api<DatabaseDetail>(`/databases/${dbId}?page=${page}`);
    if (epoch !== contextEpoch.current || (reload && currentDb.current !== dbId)) return;
    if (!applyResponse()) return;
    currentDb.current = dbId;
    setActiveDatabase(detail);
    setDatabases((list) => list.map((db) => (db.id === dbId ? { ...db, ...detail.database } : db)));
    if (!reload) {
      setView("database");
      setDrawer(false);
    }
  }

  async function createNewDatabase(payload: {
    name: string;
    template: "tasks" | "wiki_hub" | "blank";
  }) {
    const created = await api<DatabaseSummary>("/databases", {
      method: "POST",
      body: payload,
    });
    await refresh();
    await openDatabase(created.id);
    notify(t("database.createdToast"));
  }

  async function removeDatabase(dbId: string) {
    await api(`/databases/${dbId}`, { method: "DELETE" });
    setActiveDatabase(null);
    setView("doc");
    await refresh();
    notify(t("database.deletedToast"));
  }

  function replaceAgentMarkdown(md: string) {
    if (!note) startNote("");
    setRaw(md);
    notify(t("agent.replacedToast"));
  }

  function closeOpenTab(tabId: string) {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((item) => item.id === tabId);
      const next = prev.filter((item) => item.id !== tabId);
      if (note?.id === tabId) {
        const fallback = next[Math.max(0, idx - 1)] || next[0];
        if (fallback) {
          void safe(() => openNote(fallback.id))();
        } else {
          setNote(null);
          setRawState("");
          setDirty(false);
        }
      }
      return next;
    });
  }

  function insertAgentMarkdown(md: string) {
    if (!note) startNote("");
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    const eol = MD.eol(current);
    const sep = !current ? "" : current.endsWith(eol + eol) ? "" : eol + eol;
    setRaw(current + sep + md);
    notify(t("agent.insertedToast"));
  }

  function navigateHistory(delta: -1 | 1) {
    const nextIdx = navHistory.index + delta;
    if (nextIdx < 0 || nextIdx >= navHistory.stack.length) return;
    const targetId = navHistory.stack[nextIdx];
    setNavHistory((prev) => ({ ...prev, index: nextIdx }));
    void safe(() => openNote(targetId, { fromHistory: true }))();
  }

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      {
        id: "core.new-page",
        label: t("palette.cmdNewPage"),
        category: t("palette.catCore"),
        icon: "plus",
        run: () => create(),
      },
      {
        id: "core.new-database",
        label: t("database.newDatabase"),
        category: t("palette.catCore"),
        icon: "table",
        run: () => setCreateDbOpen(true),
      },
      {
        id: "core.graph",
        label: t("palette.cmdOpenGraph"),
        category: t("palette.catCore"),
        icon: "links",
        shortcut: "⌘G",
        run: () => setView((v) => (v === "graph" ? "doc" : "graph")),
      },
      {
        id: "core.marketplace",
        label: t("palette.cmdOpenMarketplace"),
        category: t("palette.catCore"),
        icon: "plugin",
        run: () => setMarketplaceOpen(true),
      },
      {
        id: "core.share",
        label: t("palette.cmdOpenShare"),
        category: t("palette.catCore"),
        icon: "lock",
        run: () => openShareModal(note?.id ? "note" : "workspace"),
      },
      {
        id: "core.theme",
        label: t("palette.cmdToggleTheme"),
        category: t("palette.catCore"),
        icon: theme === "dark" ? "sun" : "moon",
        run: () => setTheme((prev) => (prev === "dark" ? "light" : "dark")),
      },
    ];
    if (pluginDailyNotes && canEditWorkspace) {
      list.push({
        id: "plugin.daily-note",
        label: t("palette.cmdDailyNote"),
        category: t("palette.catPlugin"),
        icon: "calendar",
        run: safe(openOrCreateDailyNote),
      });
    }
    if (pluginRandomNote) {
      list.push({
        id: "plugin.random-note",
        label: t("palette.cmdRandomNote"),
        category: t("palette.catPlugin"),
        icon: "shuffle",
        run: safe(openRandomNote),
      });
    }
    if (pluginFocusMode) {
      list.push({
        id: "plugin.focus-mode",
        label: t("palette.cmdFocusMode"),
        category: t("palette.catPlugin"),
        icon: "focus",
        shortcut: "⌘⇧F",
        run: () => setFocusMode((prev) => !prev),
      });
    }
    if (pluginTemplates && canEditWorkspace) {
      for (const tpl of BUILTIN_TEMPLATES) {
        list.push({
          id: `plugin.tpl.${tpl.id}`,
          label: t("palette.cmdInsertTemplate", { name: tpl.name[lang] }),
          category: t("palette.catPlugin"),
          icon: tpl.icon,
          run: () => insertTemplateBody(tpl.name[lang], tpl.body[lang]),
        });
      }
    }
    if (pluginRagPack && note) {
      list.push(
        {
          id: "plugin.rag.summarize",
          label: t("palette.cmdRagSummarize"),
          category: t("palette.catPlugin"),
          icon: "spark",
          run: safe(() => copyRagPrompt("summarize")),
        },
        {
          id: "plugin.rag.qa",
          label: t("palette.cmdRagQa"),
          category: t("palette.catPlugin"),
          icon: "spark",
          run: safe(() => copyRagPrompt("qa")),
        },
        {
          id: "plugin.rag.refactor",
          label: t("palette.cmdRagRefactor"),
          category: t("palette.catPlugin"),
          icon: "spark",
          run: safe(() => copyRagPrompt("wiki-refactor")),
        },
      );
    }
    for (const cp of installedPlugins) {
      if (!cp.enabled || cp.source !== "custom" || !cp.manifest) continue;
      for (const cmd of cp.manifest.commands || []) {
        list.push({
          id: `custom.${cp.id}.${cmd.id}`,
          label: cmd.label,
          category: cp.manifest.name,
          emoji: cp.manifest.icon || "i:plugin",
          run: safe(async () => {
            if (cmd.action === "insert_snippet") {
              insertTemplateBody(cmd.label, cmd.content);
            } else if (cmd.action === "create_note") {
              const title = renderTemplateString(cmd.title || cmd.label);
              if (startNote(title)) {
                setRaw(renderTemplateString(cmd.content, { title }));
              }
            } else if (cmd.action === "copy_rag_prompt") {
              const text = renderTemplateString(cmd.content, {
                title: state.current.note?.title || "",
              });
              const body = window.wikiFlushBlock?.() ?? state.current.raw;
              await navigator.clipboard.writeText(`${text}\n\n---\n${body}`);
              notify(t("plugins.ragPromptCopied"));
            }
          }),
        });
      }
    }
    return list;
  }, [
    t,
    lang,
    theme,
    note,
    canEditWorkspace,
    pluginDailyNotes,
    pluginRandomNote,
    pluginFocusMode,
    pluginTemplates,
    pluginRagPack,
    installedPlugins,
  ]);
  function togglePage(id: string, expanded?: boolean) {
    setClosedPages((previous) => {
      const next = new Set(previous);
      (expanded ?? next.has(id)) ? next.delete(id) : next.add(id);
      return next;
    });
  }
  function togglePin(id: string) {
    setPinned((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        setPinsClosed(false);
      }
      return next;
    });
  }
  function pageActions(n: NoteSummary, titleId: string) {
    return (
      <Menu.Root>
        <Menu.Trigger
          className="btn icon row-action"
          aria-label={t("pageActions.triggerLabel")}
          aria-describedby={titleId}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <Icon name="more" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="pop" align="start">
            <Menu.Item className="it" onSelect={safe(() => visit(n.id))}>
              <Icon name="open" /> {t("pageActions.openPage")}
            </Menu.Item>
            <Menu.Item className="it" onSelect={() => togglePin(n.id)}>
              <Icon name="pin" />{" "}
              {pinned.has(n.id) ? t("pageActions.unpin") : t("pageActions.pinSession")}
            </Menu.Item>
            {canEditWorkspace && (
              <>
                <Menu.Item className="it" onSelect={() => createSubpage(n.id)}>
                  <Icon name="plus" /> {t("pageActions.createSubpage")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={safe(() => duplicatePage(n.id))}>
                  <Icon name="copy" /> {t("notion.duplicatePage")}
                </Menu.Item>
                <Menu.Item
                  className="it"
                  disabled={workspaceRole !== "owner"}
                  onSelect={() => setMoveTarget(n)}
                >
                  <Icon name="folder" /> {t("pageActions.movePage")}
                </Menu.Item>
              </>
            )}
            <hr />
            <Menu.Item className="it" onSelect={safe(() => copyPageDeepLink(n.id))}>
              <Icon name="link" /> {t("share.copyPageLink")}
            </Menu.Item>
            <Menu.Item
              className="it"
              onSelect={safe(async () => {
                if (note?.id !== n.id) await openNote(n.id);
                openShareModal("note");
              })}
            >
              <Icon name="lock" /> {t("share.sharePageAction")}
            </Menu.Item>
            {canEditWorkspace && (
              <Menu.Item
                className="it del"
                onSelect={safe(async () => {
                  if (!confirm(t("dialogs.confirmDelete"))) return;
                  await api("/notes/" + n.id, {
                    method: "DELETE",
                    body: { rev: n.rev },
                  });
                  if (note?.id === n.id) {
                    setNote(null);
                    setRawState("");
                    setDirty(false);
                  }
                  await refresh();
                })}
              >
                <Icon name="trash" /> {t("pageActions.deletePage")}
              </Menu.Item>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    );
  }
  function navigation(prefix: "side" | "drawer") {
    const draggedNote = draggedNoteId ? visibleNotes.get(draggedNoteId) : null;
    const canDropRoot = Boolean(draggedNoteId && canReparent(notes, draggedNoteId, null));
    return (
      <div className="nav">
        <header className="nav-top">
          <WorkspaceSwitcher
            workspaces={workspaces}
            activeId={workspaceId}
            onSwitch={(id) => void safe(() => switchWorkspace(id))()}
            onCreate={(wsName) => createNewWorkspace(wsName)}
            onOpenShare={() => {
              setDrawer(false);
              openShareModal("workspace");
            }}
            onImport={() => {
              setDrawer(false);
              document.getElementById("file")?.click();
            }}
          />
          <Button
            icon="panelLeft"
            label={t("sidebar.closeSidebar")}
            className="icon nav-close-btn"
            onClick={() => {
              setDrawer(false);
              if (!matchMedia("(max-width:699px)").matches) {
                setSideClosed(true);
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLButtonElement>('.top [data-sidebar-toggle="true"]')
                    ?.focus(),
                );
              }
            }}
          />
        </header>
        <div className="nav-quick-list">
          <button
            className="nav-quick-item"
            onClick={() => {
              setDrawer(false);
              openCommandSearch();
            }}
          >
            <Icon name="search" />
            <span>{t("common.search")}</span>
            <kbd>{shortcutPrefix}K</kbd>
          </button>
          <button
            className="nav-quick-item"
            onClick={() => {
              setPaletteMode("commands");
              setPaletteOpen(true);
              setDrawer(false);
            }}
          >
            <Icon name="auto" />
            <span>{t("palette.sidebarTrigger")}</span>
            <kbd>{shortcutPrefix}P</kbd>
          </button>
          <button
            className={"nav-quick-item" + (view === "graph" ? " active" : "")}
            onClick={() => {
              setView(view === "graph" ? "doc" : "graph");
              setDrawer(false);
            }}
          >
            <Icon name="links" />
            <span>{t("notion.knowledgeGraph")}</span>
            <kbd>{shortcutPrefix}G</kbd>
          </button>
          <button
            className={"nav-quick-item" + (view === "agent" ? " active" : "")}
            aria-current={view === "agent" ? "page" : undefined}
            onClick={openAgentChat}
          >
            <Icon name="spark" />
            <span>{t("agent.sidebarLabel")}</span>
          </button>
          {pluginDailyNotes && canEditWorkspace && (
            <button
              className="nav-quick-item"
              onClick={safe(async () => {
                setDrawer(false);
                await openOrCreateDailyNote();
              })}
            >
              <span className="page-emoji" aria-hidden="true">
                <Icon name="calendar" />
              </span>
              <span>{t("plugins.dailyNoteAction")}</span>
            </button>
          )}
          {pluginRandomNote && (
            <button
              className="nav-quick-item"
              onClick={safe(async () => {
                setDrawer(false);
                await openRandomNote();
              })}
            >
              <span className="page-emoji" aria-hidden="true">
                <Icon name="shuffle" />
              </span>
              <span>{t("plugins.randomNoteAction")}</span>
            </button>
          )}
          <button
            className="nav-quick-item"
            onClick={() => {
              setDrawer(false);
              setMarketplaceOpen(true);
            }}
          >
            <span className="page-emoji" aria-hidden="true">
              <Icon name="plugin" />
            </span>
            <span>{t("plugins.sidebarTrigger")}</span>
          </button>
          <button
            className="nav-quick-item"
            title={t("common.settings")}
            onClick={() => {
              setDrawer(false);
              setSettingsOpen(true);
            }}
          >
            <Icon name="gear" />
            <span>{t("common.settings")}</span>
          </button>
        </div>

        <div className="nav-scroll">
          {view === "agent" && (
            <section className="nav-group nav-chats" aria-label={t("agent.recent")}>
              <div className="nav-section">
                <span>{t("agent.recent")}</span>
                <button
                  className="btn icon"
                  disabled={agentChat.running}
                  aria-label={t("agent.newChat")}
                  onClick={() => {
                    agentChat.switchChat();
                    setDrawer(false);
                  }}
                >
                  <Icon name="plus" />
                </button>
              </div>
              <div className="nav-quick-item active" aria-current="true">
                <Icon name="spark" />
                <span>{agentChat.messages[0]?.prompt || t("agent.newChat")}</span>
              </div>
              {agentChat.recent.map((thread) => (
                <button
                  key={thread.id}
                  className="nav-quick-item"
                  disabled={agentChat.running}
                  onClick={() => {
                    agentChat.switchChat(thread);
                    setDrawer(false);
                  }}
                >
                  <Icon name="clock" />
                  <span>{thread.messages[0]?.prompt || thread.prompt}</span>
                </button>
              ))}
            </section>
          )}
          {(pinnedNotes.length > 0 || !pinsClosed) && (
            <section className="nav-group" aria-label={t("sidebar.pinnedAriaLabel")}>
              <button
                className="nav-section"
                aria-expanded={!pinsClosed}
                onClick={() => setPinsClosed(!pinsClosed)}
              >
                <Icon name="chev" />
                <span>{t("sidebar.pinned")}</span>
                <span className="nav-count">{pinnedNotes.length}</span>
              </button>
              {!pinsClosed && (
                <ul className="nav-compact-list">
                  {pinnedNotes.map((n) => (
                    <li key={n.id}>
                      <button
                        className="pinned-page"
                        lang=""
                        aria-current={!designing && note?.id === n.id ? "page" : undefined}
                        onClick={safe(() => visit(n.id))}
                      >
                        {n.icon ? (
                          <span className="page-emoji" aria-hidden="true">
                            <ContentIcon value={n.icon} />
                          </span>
                        ) : (
                          <Icon name="pin" />
                        )}
                        <span id={`${prefix}-pin-${n.id}`} lang="">
                          {n.title}
                        </span>
                      </button>
                      {pageActions(n, `${prefix}-pin-${n.id}`)}
                    </li>
                  ))}
                  {!pinnedNotes.length && <li className="pin-hint">{t("sidebar.pinnedHint")}</li>}
                </ul>
              )}
            </section>
          )}

          {sharedNotes.length > 0 && (
            <section className="nav-group" aria-label={t("sidebar.sharedWithMeAriaLabel")}>
              <button
                className="nav-section"
                aria-expanded={!sharedClosed}
                onClick={() => setSharedClosed(!sharedClosed)}
              >
                <Icon name="chev" />
                <span>{t("sidebar.sharedWithMe")}</span>
                <span className="nav-count">{sharedNotes.length}</span>
              </button>
              {!sharedClosed && (
                <ul className="nav-compact-list">
                  {sharedNotes.map((n) => (
                    <li key={n.id}>
                      <button
                        className="pinned-page"
                        lang=""
                        title={`${n.workspace_name} · ${t(`roles.${n.share_role}`)}`}
                        aria-current={!designing && note?.id === n.id ? "page" : undefined}
                        onClick={safe(() => visit(n.id))}
                      >
                        {n.icon ? (
                          <span className="page-emoji" aria-hidden="true">
                            <ContentIcon value={n.icon} />
                          </span>
                        ) : (
                          <Icon name="note" />
                        )}
                        <span>{n.title}</span>
                        <span className="shared-badge">{t(`roles.${n.share_role}`)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <section className="nav-group">
            <div className="nav-section workspace-section">
              <span>{t("database.sidebarHeading")}</span>
              <span className="nav-count">{databases.length}</span>
              {canEditWorkspace && (
                <Button
                  icon="plus"
                  label={t("database.newDatabase")}
                  className="icon section-icon-btn"
                  onClick={() => {
                    setDrawer(false);
                    setCreateDbOpen(true);
                  }}
                />
              )}
            </div>
            <ul className="nav-compact-list">
              {databases.map((dbItem) => (
                <li key={dbItem.id}>
                  <button
                    className="pinned-page"
                    aria-current={
                      view === "database" && activeDatabase?.database.id === dbItem.id
                        ? "page"
                        : undefined
                    }
                    onClick={safe(() => openDatabase(dbItem.id))}
                  >
                    <span className="page-emoji" aria-hidden="true">
                      <ContentIcon value={databaseIcon(dbItem.icon)} fallback="table" />
                    </span>
                    <span>{dbItem.name}</span>
                    {dbItem.row_count !== undefined && (
                      <span className="shared-badge">{dbItem.row_count}</span>
                    )}
                  </button>
                </li>
              ))}
              {!databases.length && <li className="pin-hint">{t("database.emptySidebar")}</li>}
            </ul>
          </section>

          <section className="nav-group pages-group">
            <div className="nav-section workspace-section">
              <span>{t("sidebar.pagesHeading")}</span>
              <span className="nav-count">{notes.length}</span>
              {notes.length > 0 && (
                <Button
                  icon="search"
                  label={t("sidebar.toggleFilter")}
                  className={"icon section-icon-btn" + (filterOpen || filter ? " active" : "")}
                  onClick={() => {
                    if (filterOpen && !filter) setFilterOpen(false);
                    else if (filterOpen && filter) {
                      setFilter("");
                      setFilterOpen(false);
                    } else setFilterOpen(true);
                  }}
                />
              )}
              {canEditWorkspace && (
                <Button
                  icon="plus"
                  label={t("sidebar.newPage")}
                  className="icon section-icon-btn"
                  onClick={create}
                />
              )}
            </div>

            {(filterOpen || filter) && (
              <div className="filter">
                <label className="vh" id={`${prefix}-filter-label`} htmlFor={`${prefix}-filter`}>
                  {t("sidebar.filterPages")}
                </label>
                <input
                  id={`${prefix}-filter`}
                  type="search"
                  lang={filter ? "" : undefined}
                  aria-labelledby={`${prefix}-filter-label`}
                  placeholder={t("sidebar.filterPages")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  autoFocus={filterOpen}
                />
              </div>
            )}

            {canDropRoot && draggedNote && (
              <div
                className={"drop-root-zone" + (dropTargetId === "__root__" ? " over" : "")}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropTargetId("__root__");
                }}
                onDragLeave={() => {
                  if (dropTargetId === "__root__") setDropTargetId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData("text/plain") || draggedNoteId;
                  setDraggedNoteId(null);
                  setDropTargetId(null);
                  if (id) void safe(() => moveNote(id, null))();
                }}
              >
                {t("sidebar.dropToRootHint")}
              </div>
            )}

            <ul
              className="tree notion-tree"
              role="tree"
              aria-label={t("sidebar.treeAriaLabel")}
              onKeyDown={(e) => {
                if (isComposing(e) || (e.target as HTMLElement).closest("button")) return;
                let items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=treeitem]")],
                  i = items.indexOf(document.activeElement as HTMLElement);
                if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                  e.preventDefault();
                  let next =
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? items.length - 1
                        : Math.max(
                            0,
                            Math.min(items.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)),
                          );
                  items.forEach((n, j) => (n.tabIndex = j === next ? 0 : -1));
                  items[next]?.focus();
                }
              }}
            >
              {rows.map((row, rowIndex) => {
                const n = row.note;
                const isDropTarget = dropTargetId === n.id;
                const isDragging = draggedNoteId === n.id;
                return (
                  <li
                    className={
                      "doc" + (isDropTarget ? " drop-over" : "") + (isDragging ? " dragging" : "")
                    }
                    lang=""
                    role="treeitem"
                    aria-label={n.title}
                    aria-level={row.depth + 1}
                    aria-posinset={row.position}
                    aria-setsize={row.size}
                    aria-expanded={row.hasChildren ? row.expanded : undefined}
                    aria-current={!designing && note?.id === n.id ? "page" : undefined}
                    tabIndex={rowIndex === 0 ? 0 : -1}
                    data-note-id={n.id}
                    data-parent-id={row.parentId || undefined}
                    style={{ "--page-depth": Math.min(row.depth, 8) } as React.CSSProperties}
                    key={n.id}
                    draggable={workspaceRole === "owner"}
                    onDragStart={(e) => {
                      if (!canEditWorkspace) return;
                      e.dataTransfer.setData("text/plain", n.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDraggedNoteId(n.id);
                    }}
                    onDragEnd={() => {
                      setDraggedNoteId(null);
                      setDropTargetId(null);
                    }}
                    onDragOver={(e) => {
                      if (!draggedNoteId || !canReparent(notes, draggedNoteId, n.id)) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropTargetId !== n.id) setDropTargetId(n.id);
                    }}
                    onDragLeave={() => {
                      if (dropTargetId === n.id) setDropTargetId(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const sourceId = e.dataTransfer.getData("text/plain") || draggedNoteId;
                      setDraggedNoteId(null);
                      setDropTargetId(null);
                      if (sourceId && canReparent(notes, sourceId, n.id)) {
                        void safe(() => moveNote(sourceId, n.id))();
                      }
                    }}
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("button")) return;
                      safe(() => visit(n.id))();
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || isComposing(e)) return;
                      if (e.key === "Enter") safe(() => visit(n.id))();
                      if (e.key === "ArrowRight" && row.hasChildren) {
                        e.preventDefault();
                        if (!row.expanded) togglePage(n.id, true);
                        else
                          [...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>(".doc")]
                            .find((item) => item.dataset.parentId === n.id)
                            ?.focus();
                      }
                      if (e.key === "ArrowLeft") {
                        e.preventDefault();
                        if (row.hasChildren && row.expanded && !filter) togglePage(n.id, false);
                        else if (row.parentId)
                          [...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>(".doc")]
                            .find((item) => item.dataset.noteId === row.parentId)
                            ?.focus();
                      }
                    }}
                  >
                    <div className="r">
                      {row.depth > 0 && (
                        <span className="tree-guides" aria-hidden="true">
                          {Array.from({ length: Math.min(row.depth, 8) }, (_, d) => (
                            <span
                              key={d}
                              className="tree-guide"
                              style={{ left: `${14 + d * 16}px` }}
                            />
                          ))}
                        </span>
                      )}
                      {row.hasChildren ? (
                        <button
                          className="page-expander"
                          aria-label={
                            row.expanded
                              ? t("sidebar.collapseChildren")
                              : t("sidebar.expandChildren")
                          }
                          aria-describedby={`${prefix}-page-${n.id}`}
                          aria-expanded={row.expanded}
                          disabled={!!filter}
                          title={filter ? t("sidebar.clearFilterToCollapse") : undefined}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePage(n.id);
                          }}
                        >
                          <Icon name="chev" />
                        </button>
                      ) : (
                        <span className="page-expander-spacer" aria-hidden="true" />
                      )}
                      {n.icon ? (
                        <span className="page-emoji" aria-hidden="true">
                          <ContentIcon value={n.icon} />
                        </span>
                      ) : (
                        <Icon name="note" />
                      )}
                      <span className="page-name" id={`${prefix}-page-${n.id}`} lang="">
                        {n.title}
                      </span>
                      {canEditWorkspace && (
                        <Button
                          className="icon row-action subpage-action"
                          icon="plus"
                          label={t("sidebar.createSubpage")}
                          onClick={(e) => {
                            e.stopPropagation();
                            createSubpage(n.id);
                          }}
                        />
                      )}
                      {pageActions(n, `${prefix}-page-${n.id}`)}
                    </div>
                  </li>
                );
              })}
              {!rows.length && filter && (
                <li className="tree-empty">{t("sidebar.noMatchingPages")}</li>
              )}
              {!notes.length && !filter && (
                <li className="tree-empty">
                  <p>{t("sidebar.emptyWorkspaceHint")}</p>
                  {canEditWorkspace && (
                    <Button className="line" icon="plus" onClick={create}>
                      {t("sidebar.createFirstPage")}
                    </Button>
                  )}
                </li>
              )}
            </ul>
          </section>
        </div>

        <footer className="nav-footer-bar">
          <Button
            icon="palette"
            className="org"
            aria-current={designing ? "page" : undefined}
            onClick={openDesign}
          >
            <span>{t("sidebar.designSystem")}</span>
          </Button>
          <div className="account-strip">
            <Button
              icon={theme === "dark" ? "sun" : "moon"}
              label={theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
              className="icon"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            />
            <Menu.Root>
              <Menu.Trigger
                className="btn lang-btn"
                aria-label={t("language.switchAriaLabel")}
                title={t("language.switchAriaLabel")}
              >
                {lang.toUpperCase()}
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" side="top">
                  <Menu.Label className="lab">{t("language.label")}</Menu.Label>
                  <Menu.Item className="it" onSelect={() => void setLanguage("ko")}>
                    {lang === "ko" && <Icon name="ok" />} {t("language.ko")}
                  </Menu.Item>
                  <Menu.Item className="it" onSelect={() => void setLanguage("en")}>
                    {lang === "en" && <Icon name="ok" />} {t("language.en")}
                  </Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
            <Menu.Root>
              <Menu.Trigger className="btn account" aria-label={t("sidebar.accountMenuLabel")}>
                <Icon name="account" />
                <span className="account-name">{user?.display_name || t("common.account")}</span>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" side="top" align="end">
                  <Menu.Label className="lab">
                    {user
                      ? `@${user.username}${user.is_admin ? ` · ${t("roles.admin")}` : ""}`
                      : t("sidebar.currentSession")}
                  </Menu.Label>
                  <Menu.Item
                    className="it"
                    onSelect={() => {
                      setDrawer(false);
                      setSettingsOpen(true);
                    }}
                  >
                    <Icon name="gear" /> {t("common.settings")}
                  </Menu.Item>
                  <hr />
                  <Menu.Item
                    className="it del"
                    onSelect={safe(async () => {
                      const flushed = window.wikiFlushBlock?.() ?? state.current.raw;
                      if (
                        (state.current.dirty || flushed !== state.current.raw) &&
                        !confirm(t("dialogs.discardBeforeSignOut"))
                      )
                        return;
                      await api("/logout", { method: "POST" });
                      setCsrf(null);
                      setUser(null);
                      workspaceIdRef.current = null;
                      setWorkspaceId(null);
                      try {
                        localStorage.removeItem("graphstead-workspace");
                      } catch {}
                      setWorkspaces([]);
                      setSharedNotes([]);
                      clearContext();
                      api("/setup/status")
                        .then((s) => {
                          setSetupEnabled(s.enabled);
                          setSignupEnabled(Boolean(s.signup_enabled));
                        })
                        .catch(() => {});
                    })}
                  >
                    {t("common.signOut")}
                  </Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          </div>
        </footer>
      </div>
    );
  }
  function agentPanel(full: boolean) {
    return (
      <AgentPanel
        key={workspaceId}
        chat={agentChat}
        full={full}
        workspaceName={activeWorkspaceName}
        onNavigation={() => (compactSettings ? setDrawer(true) : setSideClosed((prev) => !prev))}
        onBack={() => setView(previousView.current)}
        onToggleFull={full ? dockAgent : openAgentChat}
        settingsVersion={agentSettingsVersion}
        api={api}
        note={note}
        raw={raw}
        canEdit={canEditWorkspace}
        externalTrigger={agentTrigger}
        onOpenNote={(id, opts) => void safe(() => openNote(id, opts))()}
        onInsertMarkdown={(md) => {
          insertAgentMarkdown(md);
          setView("doc");
          setSheet(false);
        }}
        onReplaceMarkdown={(md) => {
          if (confirm(t("agent.confirmReplace") + " " + note?.title)) {
            replaceAgentMarkdown(md);
            setView("doc");
            setSheet(false);
          }
        }}
        onCreateFromDraft={(title, md) => {
          if (startNote(title)) {
            setRaw(md);
            setSheet(false);
          }
        }}
        onInsertWikiLink={(id, title) => {
          setView("doc");
          setSheet(false);
          insertWikiLinkToNote({
            id,
            title,
            rev: 1,
            indexed: 1,
            updated: "",
          });
        }}
        onOpenSettings={() => {
          setSettingsTab("agent");
          setSettingsOpen(true);
        }}
        onNotify={notify}
      />
    );
  }

  function context() {
    const isIndexed = Boolean(note?.id && note.indexed === note.rev && note.rev > 0);
    return (
      <div className="ctx">
        <Tabs.Root value={contextTab} onValueChange={setContextTab}>
          <header>
            <Tabs.List className="tabs ctx-tabs" aria-label={t("context.tabsLabel")}>
              <Tabs.Trigger value="agent">
                <span aria-hidden="true">
                  <Icon name="spark" />
                </span>
                {t("agent.tabLabel")}
              </Tabs.Trigger>
              <Tabs.Trigger value="links">
                <Icon name="links" />
                {t("context.connections")}
              </Tabs.Trigger>
              <Tabs.Trigger value="toc">
                <Icon name="toc" />
                {t("context.toc")}
              </Tabs.Trigger>
              {pluginTagExplorer && (
                <Tabs.Trigger value="tags">
                  <Icon name="hash" />
                  {t("plugins.tagTabLabel")}
                </Tabs.Trigger>
              )}
              <Tabs.Trigger value="rag">
                <Icon name="auto" />
                {t("rag.tabLabel")}
              </Tabs.Trigger>
            </Tabs.List>
            <Button
              icon="x"
              label={t("context.closePanel")}
              className="icon"
              onClick={() => {
                setContextClosed(true);
                setSheet(false);
              }}
            />
          </header>
          <Tabs.Content value="agent" className="agent-tab-content">
            {agentPanel(false)}
          </Tabs.Content>
          <Tabs.Content value="toc">
            <KnowledgeSection title={t("context.toc")} count={headings.length}>
              <ul className="toc">
                {headings.map((b) => {
                  const level = Math.max(0, Number(b.type.slice(1)) - 1);
                  const headingText = MD.plain(raw.slice(b.start, b.end));
                  return (
                    <li key={b.start}>
                      <button
                        style={{ "--d": level } as React.CSSProperties}
                        onClick={(event) => {
                          pendingToc.current = {
                            button: event.currentTarget,
                            id: note?.id,
                            epoch: contextEpoch.current,
                            start: raw.slice(0, b.start).replace(/\r\n?/g, "\n").length,
                            end: raw.slice(0, b.end).replace(/\r\n?/g, "\n").length,
                          };
                          changeMode("source");
                          setView("doc");
                          setSheet(false);
                          if (!sheet) requestAnimationFrame(focusTocSelection);
                        }}
                      >
                        {headingText}
                      </button>
                    </li>
                  );
                })}
                {!headings.length && <li className="none">{t("context.emptyToc")}</li>}
              </ul>
            </KnowledgeSection>
          </Tabs.Content>
          <Tabs.Content value="links">
            <KnowledgeSection title={t("context.connections")} initiallyOpen={false}>
              <ObsidianGraph
                graph={graph}
                notes={notes}
                activeNoteId={note?.id}
                mode="local"
                onOpenNote={safe(openNote)}
              />
              <Button
                icon="open"
                className="line full-width"
                onClick={() => {
                  setView("graph");
                  setSheet(false);
                }}
              >
                {t("context.openFullGraph")}
              </Button>
            </KnowledgeSection>
            <KnowledgeSection
              title={lang === "ko" ? "나간 링크" : "Outgoing links"}
              count={
                graph.nodes.filter((target) =>
                  graph.edges.some((edge) => edge.source === note?.id && edge.target === target.id),
                ).length
              }
            >
              {graph.nodes
                .filter((target) =>
                  graph.edges.some((edge) => edge.source === note?.id && edge.target === target.id),
                )
                .map((target) => (
                  <button
                    className="bl"
                    data-note-id={target.id}
                    key={target.id}
                    onClick={safe(() => openInspectedNote(target.id))}
                  >
                    <b lang="">{target.title}</b>
                    <span>{lang === "ko" ? "연결된 문서 열기" : "Open linked page"}</span>
                  </button>
                ))}
            </KnowledgeSection>
            <KnowledgeSection title={t("context.backlinksHeading")} count={backlinks.length}>
              <h3>
                <Icon name="in" />
                {section
                  ? t("context.backlinksWithSection", { section })
                  : t("context.backlinksHeading")}{" "}
                <span className="n">{backlinks.length}</span>
              </h3>
              {backlinks.map((b) => (
                <button
                  className="bl"
                  data-note-id={b.id}
                  key={b.id}
                  onClick={safe(() => openInspectedNote(b.id, { anchor: b.anchor }))}
                >
                  <b>{b.title}</b>
                  <span>{b.context || t("context.defaultBacklinkContext")}</span>
                </button>
              ))}
              {!backlinks.length && <p className="none">{t("context.noBacklinks")}</p>}
            </KnowledgeSection>

            {pluginUnlinkedMentions && note?.id && (
              <>
                <h3>
                  <Icon name="mention" />
                  {t("graph.unlinkedHeading")} <span className="n">{unlinkedMentions.length}</span>
                </h3>
                <div className="unlinked-list">
                  {unlinkedMentions.map((m) => (
                    <div className="unlinked-row" key={m.id}>
                      <div className="unlinked-meta">
                        <b>{m.title}</b>
                        <span>{m.snippet}</span>
                      </div>
                      {canEditWorkspace && (
                        <button
                          type="button"
                          className="btn line"
                          onClick={safe(() => linkUnlinkedMention(m.id))}
                        >
                          {t("graph.unlinkedLinkBtn")}
                        </button>
                      )}
                    </div>
                  ))}
                  {!unlinkedMentions.length && <p className="none">{t("graph.noUnlinked")}</p>}
                </div>
              </>
            )}
          </Tabs.Content>
          {pluginTagExplorer && (
            <Tabs.Content value="tags">
              <ul className="tag-explorer-list">
                {workspaceTags.map((item) => (
                  <li key={item.tag}>
                    <button
                      type="button"
                      className="tag-explorer-item"
                      onClick={() => {
                        openCommandSearch(item.tag, "keyword");
                      }}
                    >
                      <span className="tag-explorer-name">#{item.tag}</span>
                      <span className="nav-count">{item.count}</span>
                    </button>
                  </li>
                ))}
                {!workspaceTags.length && <li className="none">{t("plugins.tagEmpty")}</li>}
              </ul>
            </Tabs.Content>
          )}
          <Tabs.Content value="rag" className="rag-panel">
            <div className="rag-card">
              <div className="rag-card-head">
                <span className={"rag-dot" + (isIndexed ? " ok" : "")} />
                <b>{t("rag.indexStatusHeading")}</b>
              </div>
              <p className="rag-status-line">
                {!note?.id
                  ? t("rag.notSavedYet")
                  : isIndexed
                    ? t("rag.indexedReady", { rev: note.rev })
                    : t("rag.indexedPending", { rev: note.rev })}
              </p>
              {status?.embedding && (
                <p className="share-sub">
                  {t("rag.embeddingModel")}: {status.embedding}
                </p>
              )}
              <div className="rag-actions">
                {note && (
                  <Button
                    className="line full-width"
                    icon="copy"
                    onClick={safe(copyPageRagContext)}
                  >
                    {t("rag.copyPageContext")}
                  </Button>
                )}
                <Button
                  className="line full-width"
                  icon="auto"
                  onClick={safe(async () => {
                    await api("/reindex", { method: "POST" });
                    notify(t("toasts.reindexRequested"));
                  })}
                >
                  {t("settings.reindex")}
                </Button>
              </div>
            </div>

            {annotations && (
              <div className="rag-card">
                <div className="rag-card-head">
                  <Icon name="auto" />
                  <b>{t("context.automaticHeading")}</b>
                </div>
                <div className="tag-row">
                  {annotations.manual.tags.map((tag) => (
                    <span className="tag" key={"manual" + tag}>
                      <Icon name="manual" />
                      {tag}
                    </span>
                  ))}
                  {annotations.derived?.tags.map((tag) => (
                    <span className="tag auto" key={tag}>
                      <Icon name="device" />
                      {tag}
                    </span>
                  ))}
                  {annotations.manual.categories.map((cat) => (
                    <span className="tag" key={cat}>
                      {cat}
                    </span>
                  ))}
                  {annotations.derived?.categories.map((cat) => (
                    <span className="tag auto" key={cat}>
                      {cat}
                    </span>
                  ))}
                </div>
                {annotations.derived && (
                  <p className="share-sub">
                    {t("context.derivedMeta", {
                      provider: annotations.derived.provider.includes("sanhouse")
                        ? t("context.providerJevAndDevice")
                        : t("context.providerDevice"),
                      rev: annotations.derived.source_rev,
                      applied: new Date(annotations.derived.applied).toLocaleString(i18n.language),
                    })}
                  </p>
                )}
                <Button
                  className="line full-width"
                  icon="gear"
                  onClick={() => {
                    setSettingsTab("organization");
                    setSettingsOpen(true);
                  }}
                >
                  {t("context.manageAutoAndManual")}
                </Button>
              </div>
            )}

            {pluginRagPack && note && (
              <div className="rag-card">
                <div className="rag-card-head">
                  <span aria-hidden="true">
                    <Icon name="spark" />
                  </span>
                  <b>{t("plugins.ragPackHeading")}</b>
                </div>
                <div className="rag-prompt-btns">
                  <Button
                    className="line full-width"
                    icon="copy"
                    onClick={safe(() => copyRagPrompt("summarize"))}
                  >
                    {t("palette.cmdRagSummarize")}
                  </Button>
                  <Button
                    className="line full-width"
                    icon="copy"
                    onClick={safe(() => copyRagPrompt("qa"))}
                  >
                    {t("palette.cmdRagQa")}
                  </Button>
                  <Button
                    className="line full-width"
                    icon="copy"
                    onClick={safe(() => copyRagPrompt("wiki-refactor"))}
                  >
                    {t("palette.cmdRagRefactor")}
                  </Button>
                </div>
              </div>
            )}

            <div className="rag-card">
              <div className="rag-card-head">
                <Icon name="lock" />
                <b>{t("rag.quickMcpHeading")}</b>
              </div>
              <p className="share-desc">{t("rag.quickMcpDescription")}</p>
              <Button
                className="line full-width"
                icon="open"
                onClick={() => {
                  setSettingsTab("mcp");
                  setSettingsOpen(true);
                }}
              >
                {t("rag.openMcpSettings")}
              </Button>
            </div>
          </Tabs.Content>
        </Tabs.Root>
      </div>
    );
  }
  if (activeShareToken)
    return (
      <PublicShareView
        api={api}
        token={activeShareToken}
        isAuthenticated={csrf !== null}
        theme={theme}
        onToggleTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
        onAcceptInvite={acceptShareInviteToken}
        onProceedToAuth={(tok) => {
          setPendingInviteToken(tok);
          setActiveShareToken(null);
        }}
        onExitShare={() => {
          setActiveShareToken(null);
          setPendingInviteToken(null);
          clearShareUrlFromAddressBar();
        }}
      />
    );
  if (csrf === null)
    return (
      <main className="login-pane">
        <div className="login-pane-header">
          <h1>
            <span className="brand">
              <img
                className="brand-mark brand-mark-light"
                src="/static/brand-mark-light.svg"
                width="32"
                height="32"
                alt=""
              />
              <img
                className="brand-mark brand-mark-dark"
                src="/static/brand-mark-dark.svg"
                width="32"
                height="32"
                alt=""
              />
              {t("brand")}
            </span>
          </h1>
          <div className="lang-seg">
            <Segment
              value={lang}
              onChange={(value) => void setLanguage(value as Language)}
              label={t("language.switchAriaLabel")}
              items={[
                ["ko", t("language.ko")],
                ["en", t("language.en")],
              ]}
            />
          </div>
        </div>
        {setupEnabled === false && signupEnabled && (
          <div className="auth-tabs">
            <Segment
              value={authMode}
              onChange={(v) => {
                setAuthMode(v as "login" | "signup");
                setLoginError("");
              }}
              label={t("auth.modeTabLabel")}
              items={[
                ["login", t("auth.signIn")],
                ["signup", t("auth.signUp")],
              ]}
            />
          </div>
        )}
        <p>
          {setupEnabled
            ? t("auth.setupPrompt")
            : setupEnabled === false
              ? authMode === "signup" && signupEnabled
                ? t("auth.signUpPrompt")
                : t("auth.loginPrompt")
              : t("auth.checkingPrompt")}
        </p>
        {setupEnabled && <p>{t("auth.setupDescription")}</p>}
        {setupEnabled === false && !signupEnabled && (
          <p className="share-sub">{t("auth.signUpDisabledNotice")}</p>
        )}
        {setupEnabled !== null && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (authBusy) return;
              setAuthBusy(true);
              setLoginError("");
              const formElement = e.currentTarget;
              const isRegister = Boolean(setupEnabled || (signupEnabled && authMode === "signup"));
              try {
                const form = new FormData(formElement);
                if (isRegister && form.get("password") !== form.get("confirmation")) {
                  throw new Error(t("auth.passwordMismatch"));
                }
                const challenge = setupEnabled
                  ? await api("/setup/bootstrap", { method: "POST" })
                  : null;
                const endpoint = setupEnabled ? "/setup/owner" : isRegister ? "/signup" : "/login";
                const payload: Record<string, unknown> = {
                  username: form.get("username"),
                  password: form.get("password"),
                };
                if (isRegister) payload.confirmation = form.get("confirmation");
                if (!setupEnabled && isRegister) {
                  const dn = String(form.get("display_name") || "").trim();
                  if (dn) payload.display_name = dn;
                }
                const r = await api(endpoint, {
                  method: "POST",
                  headers: challenge ? { "X-CSRF": challenge.csrf } : {},
                  body: payload,
                });
                csrfRef.current = r.csrf;
                if (r.user) setUser(r.user);
                if (r.workspace_id) {
                  workspaceIdRef.current = r.workspace_id;
                  setWorkspaceId(r.workspace_id);
                }
                if (r.role !== undefined) setWorkspaceRole(r.role);
                setSetupEnabled(false);
                setAuthMode("login");
                setCsrf(r.csrf);
                formElement.reset();
                if (pendingInviteToken) {
                  await acceptShareInviteToken(pendingInviteToken);
                } else {
                  await refresh();
                }
              } catch (err) {
                formElement.reset();
                setLoginError(formatError(err));
                api("/setup/status")
                  .then((s) => {
                    setSetupEnabled(s.enabled);
                    setSignupEnabled(Boolean(s.signup_enabled));
                    if (!s.signup_enabled) setAuthMode("login");
                  })
                  .catch(() => setSetupEnabled(null));
              } finally {
                setAuthBusy(false);
              }
            }}
          >
            <label>
              {t("auth.username")}
              <input
                name="username"
                autoComplete="username"
                defaultValue={setupEnabled ? "owner" : ""}
                maxLength={setupEnabled || authMode === "signup" ? 64 : undefined}
                pattern={
                  setupEnabled || authMode === "signup"
                    ? "[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}"
                    : undefined
                }
                required
              />
            </label>
            {!setupEnabled && signupEnabled && authMode === "signup" && (
              <label>
                {t("auth.displayName")}
                <input
                  name="display_name"
                  placeholder={t("auth.displayNamePlaceholder")}
                  maxLength={100}
                />
              </label>
            )}
            <label>
              {t("auth.password")}
              <input
                name="password"
                type="password"
                autoComplete={
                  setupEnabled || authMode === "signup" ? "new-password" : "current-password"
                }
                minLength={setupEnabled || authMode === "signup" ? 12 : undefined}
                maxLength={setupEnabled || authMode === "signup" ? 1024 : undefined}
                required
              />
            </label>
            {(setupEnabled || (signupEnabled && authMode === "signup")) && (
              <label>
                {t("auth.confirmPassword")}
                <input
                  name="confirmation"
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  maxLength={1024}
                  required
                />
                <small>{t("auth.passwordHint")}</small>
              </label>
            )}
            <Button className="pri" type="submit" disabled={authBusy}>
              {authBusy
                ? t("auth.submitting")
                : setupEnabled
                  ? t("auth.createOwner")
                  : signupEnabled && authMode === "signup"
                    ? t("auth.signUp")
                    : t("auth.signIn")}
            </Button>
          </form>
        )}
        <p role="alert">{loginError}</p>
      </main>
    );
  const sourceEditor = (
    <div className="srcwrap source-live" lang="">
      <label className="vh" htmlFor="m3-source" lang={lang}>
        {lang === "ko" ? "Markdown 원문" : "Markdown source"}
      </label>
      <textarea
        id="m3-source"
        ref={source}
        readOnly={!canEditWorkspace}
        spellCheck={false}
        value={raw.replace(/\r\n?/g, "\n")}
        onChange={(event) => setRaw(MD.applyLf(raw, event.target.value))}
      />
    </div>
  );
  function pageHeading() {
    if (!note) return null;
    const hasCover = Boolean(note.cover);
    return (
      <header className={"page-heading" + (hasCover ? " has-cover" : "")}>
        {note.icon && (
          <IconPickerMenu
            icon={note.icon}
            onSelect={(icon) => void safe(() => updateMeta({ icon }))()}
            trigger={
              <button
                type="button"
                className={"page-hero-icon" + (hasCover ? " over-cover" : "")}
                aria-label={t("notion.chooseIcon")}
              >
                <ContentIcon value={note.icon} />
              </button>
            }
          />
        )}
        <div className="page-hover-controls">
          {!note.icon && (
            <IconPickerMenu
              icon={note.icon}
              onSelect={(icon) => void safe(() => updateMeta({ icon }))()}
              trigger={
                <button type="button" className="notion-ghost-btn">
                  <Icon name="star" /> {t("notion.addIcon")}
                </button>
              }
            />
          )}
          {!hasCover && (
            <button
              type="button"
              className="notion-ghost-btn"
              onClick={() => void safe(() => updateMeta({ cover: "gradient-slate" }))()}
            >
              <Icon name="image" /> {t("notion.addCover")}
            </button>
          )}
          {notes.length > 0 && (
            <button
              type="button"
              className="notion-ghost-btn"
              onClick={() => setWikiLinkOpen(true)}
            >
              <Icon name="link" /> {t("notion.insertWikiLink")}
            </button>
          )}
          <Menu.Root>
            <Menu.Trigger type="button" className="notion-ghost-btn">
              <Icon name="spark" /> {t("agent.pageAiTrigger")}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop" align="start">
                <Menu.Item className="it" onSelect={() => triggerAgentAction("summarize")}>
                  <Icon name="spark" /> {t("agent.quickSummarize")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("continue")}>
                  <Icon name="pen" /> {t("agent.quickContinue")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("improve")}>
                  <Icon name="auto" /> {t("agent.quickImprove")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("shorten")}>
                  <Icon name="down" /> {t("agent.quickShorten")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("expand")}>
                  <Icon name="up" /> {t("agent.quickExpand")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("translate")}>
                  <Icon name="globe" /> {t("agent.quickTranslate")}
                </Menu.Item>
                <hr />
                <Menu.Item className="it" onSelect={() => triggerAgentAction("suggest_links")}>
                  <Icon name="link" /> {t("agent.quickLinks")}
                </Menu.Item>
                <Menu.Item className="it" onSelect={() => triggerAgentAction("extract_tasks")}>
                  <Icon name="check" /> {t("agent.quickTasks")}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
          {pluginTemplates && canEditWorkspace && (
            <Menu.Root>
              <Menu.Trigger type="button" className="notion-ghost-btn">
                <Icon name="plugin" /> {t("plugins.insertTemplateAction")}
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" align="start">
                  {BUILTIN_TEMPLATES.map((tpl) => (
                    <Menu.Item
                      key={tpl.id}
                      className="it"
                      onSelect={() => insertTemplateBody(tpl.name[lang], tpl.body[lang])}
                    >
                      <Icon name={tpl.icon} /> {tpl.name[lang]}
                    </Menu.Item>
                  ))}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>
        <span className="vh" id="page-title-label">
          {t("editor.pageTitleLabel")}
        </span>
        <textarea
          id="note-title"
          rows={1}
          lang={note.title ? "" : undefined}
          aria-labelledby="page-title-label"
          placeholder={t("editor.untitledPlaceholder")}
          value={note.title}
          onChange={(e) => {
            setNote({ ...note, title: e.target.value.replace(/[\r\n]+/g, " ") });
            setDirty(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isComposing(e)) {
              e.preventDefault();
              document
                .querySelector<HTMLElement>('#blocks [contenteditable="true"], #blocks textarea')
                ?.focus();
            }
          }}
        />
        {annotations &&
          (annotations.manual.tags.length > 0 || annotations.manual.categories.length > 0) && (
            <div className="page-metadata" aria-label={t("editor.pageMetadataLabel")}>
              {annotations.manual.categories.map((cat) => (
                <span className="tag" key={"cat:" + cat} lang="">
                  {cat}
                </span>
              ))}
              {annotations.manual.tags.map((tag) => (
                <span className="tag" key={"tag:" + tag} lang="">
                  #{tag}
                </span>
              ))}
            </div>
          )}
      </header>
    );
  }
  return (
    <>
      <a className="skip" href="#main">
        {t("common.skipToContent")}
      </a>
      <div
        id="app"
        style={
          { "--side": `${sideWidth}px`, "--context": `${contextWidth}px` } as React.CSSProperties
        }
        data-side={sideClosed ? "closed" : undefined}
        data-context={view === "agent" || designing || contextClosed ? "closed" : undefined}
        data-focus={focusMode ? "true" : undefined}
      >
        <nav className="activity-rail" aria-label={t("sidebar.navigationLabel")}>
          <button
            type="button"
            className={"rail-btn" + (!sideClosed ? " active" : "")}
            title={t("agent.railExplorer")}
            aria-label={t("agent.railExplorer")}
            onClick={() => setSideClosed((prev) => !prev)}
          >
            <Icon name="folder" />
          </button>
          <button
            type="button"
            className="rail-btn"
            title={t("common.search")}
            aria-label={t("common.search")}
            onClick={() => openCommandSearch()}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className={"rail-btn" + (view === "database" ? " active" : "")}
            title={t("agent.railDatabases")}
            aria-label={t("agent.railDatabases")}
            onClick={() => {
              if (databases.length > 0) void safe(() => openDatabase(databases[0].id))();
              else setCreateDbOpen(true);
            }}
          >
            <Icon name="table" />
          </button>
          <button
            type="button"
            className={"rail-btn" + (view === "graph" ? " active" : "")}
            title={t("agent.railGraph")}
            aria-label={t("agent.railGraph")}
            onClick={() => setView((v) => (v === "graph" ? "doc" : "graph"))}
          >
            <Icon name="links" />
          </button>
          <button
            type="button"
            className={"rail-btn" + (view === "agent" ? " active" : "")}
            title={t("agent.sidebarLabel")}
            aria-label={t("agent.sidebarLabel")}
            onClick={openAgentChat}
          >
            <span aria-hidden="true">
              <Icon name="spark" />
            </span>
          </button>
          <button
            type="button"
            className={"rail-btn" + (marketplaceOpen ? " active" : "")}
            title={t("agent.railPlugins")}
            aria-label={t("agent.railPlugins")}
            onClick={() => setMarketplaceOpen(true)}
          >
            <span aria-hidden="true">
              <Icon name="plugin" />
            </span>
          </button>
          <span className="rail-spacer" />
          <button
            type="button"
            className="rail-btn"
            title={theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
            aria-label={theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
          <button
            type="button"
            className="rail-btn"
            title={t("common.settings")}
            aria-label={t("common.settings")}
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="gear" />
          </button>
        </nav>
        <aside id="side" aria-label={t("sidebar.navigationLabel")}>
          {navigation("side")}
          <SidebarResize width={sideWidth} onChange={setSideWidth} />
        </aside>
        <main
          id="main"
          tabIndex={-1}
          data-view={designing ? "design" : undefined}
          onClick={followLink}
        >
          {view === "agent" ? (
            agentPanel(true)
          ) : (
            <>
              {openTabs.length > 0 && (
                <div className="doc-tabs" role="tablist" aria-label={t("topbar.pagePathLabel")}>
                  {openTabs.map((tabItem) => {
                    const isActive = view === "doc" && note?.id === tabItem.id;
                    const liveSummary = visibleNotes.get(tabItem.id);
                    const label = liveSummary?.title || tabItem.title;
                    const icon = liveSummary?.icon ?? tabItem.icon;
                    return (
                      <div
                        key={tabItem.id}
                        role="tab"
                        tabIndex={0}
                        aria-selected={isActive}
                        className={"doc-tab" + (isActive ? " active" : "")}
                        onClick={() => {
                          if (note?.id === tabItem.id) setView("doc");
                          else void safe(() => openNote(tabItem.id))();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (note?.id === tabItem.id) setView("doc");
                            else void safe(() => openNote(tabItem.id))();
                          }
                        }}
                      >
                        {icon ? (
                          <span className="page-emoji" aria-hidden="true">
                            <ContentIcon value={icon} />
                          </span>
                        ) : (
                          <Icon name="note" />
                        )}
                        <span className="doc-tab-title">{label}</span>
                        {isActive && dirty && <span className="doc-tab-dirty" aria-hidden="true" />}
                        <button
                          type="button"
                          className="doc-tab-close"
                          aria-label={t("agent.closeTab")}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeOpenTab(tabItem.id);
                          }}
                        >
                          <Icon name="x" />
                        </button>
                      </div>
                    );
                  })}
                  {canEditWorkspace && (
                    <button
                      type="button"
                      className="doc-tab-add"
                      title={t("agent.newTab")}
                      aria-label={t("agent.newTab")}
                      onClick={create}
                    >
                      <Icon name="plus" />
                    </button>
                  )}
                </div>
              )}
              <div className="top">
                <Button
                  className="icon"
                  icon="panelLeft"
                  data-sidebar-toggle="true"
                  label={t("sidebar.toggleSidebar")}
                  aria-expanded={matchMedia("(max-width:699px)").matches ? drawer : !sideClosed}
                  onClick={() =>
                    matchMedia("(max-width:699px)").matches
                      ? setDrawer(true)
                      : setSideClosed(!sideClosed)
                  }
                />
                <div className="history-nav">
                  <Button
                    className="icon"
                    icon="undo"
                    label={t("plugins.historyBack")}
                    disabled={navHistory.index <= 0}
                    onClick={() => navigateHistory(-1)}
                  />
                  <Button
                    className="icon"
                    icon="redo"
                    label={t("plugins.historyForward")}
                    disabled={
                      navHistory.index < 0 || navHistory.index >= navHistory.stack.length - 1
                    }
                    onClick={() => navigateHistory(1)}
                  />
                </div>
                <nav className="crumb" aria-label={t("topbar.pagePathLabel")}>
                  {designing && (
                    <span className="crumb-design-icon" aria-hidden="true">
                      <Icon name="palette" />
                    </span>
                  )}
                  <span className="crumb-ws" title={activeWorkspaceName}>
                    {activeWorkspaceName}
                  </span>
                  {ancestorNotes.length > 2 && (
                    <>
                      <span className="crumb-sep" aria-hidden="true">
                        /
                      </span>
                      <span className="crumb-ellipsis">…</span>
                    </>
                  )}
                  {ancestorNotes.slice(-2).map((anc) => (
                    <React.Fragment key={anc.id}>
                      <span className="crumb-sep" aria-hidden="true">
                        /
                      </span>
                      <button
                        type="button"
                        className="crumb-link"
                        lang=""
                        onClick={safe(() => openNote(anc.id))}
                      >
                        {anc.title}
                      </button>
                    </React.Fragment>
                  ))}
                  <span className="crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <span
                    className="crumb-title"
                    aria-current="page"
                    lang={note?.title && !designing ? "" : undefined}
                  >
                    {!designing && note?.icon && <ContentIcon value={note.icon} />}
                    {designing
                      ? t("sidebar.designSystem")
                      : note?.title || t("sidebar.gettingStarted")}
                  </span>
                </nav>
                {designing && note && (
                  <Button className="design-back" icon="note" onClick={() => setView("doc")}>
                    {t("topbar.backToPage")}
                  </Button>
                )}
                <button
                  className="save"
                  onClick={safe(save)}
                  aria-label={t("topbar.savePageLabel")}
                  disabled={!note || saving}
                  data-dirty={dirty || conflict ? "true" : undefined}
                >
                  <Icon
                    name={
                      !note
                        ? "note"
                        : conflict
                          ? "warn"
                          : saving
                            ? "clock"
                            : dirty || !note.id
                              ? "manual"
                              : "ok"
                    }
                  />
                  <span>
                    {!note
                      ? t("topbar.noPage")
                      : conflict
                        ? t("common.conflict")
                        : saving
                          ? t("common.saving")
                          : dirty
                            ? t("common.unsaved")
                            : note.id
                              ? t("common.saved")
                              : t("common.draft")}
                  </span>
                </button>
                <Button
                  className="access-state"
                  icon="lock"
                  label={t("topbar.accessUnavailable")}
                  onClick={() => openShareModal(note?.id ? "note" : "workspace")}
                >
                  <span className="access-label">{t("topbar.access")}</span>
                </Button>
                {note?.id && (
                  <Button
                    className={"icon star-btn" + (pinned.has(note.id) ? " active" : "")}
                    icon="pin"
                    label={
                      pinned.has(note.id) ? t("notion.favoriteRemove") : t("notion.favoriteAdd")
                    }
                    onClick={() => togglePin(note.id!)}
                  />
                )}
                <Button
                  className="icon m-only"
                  icon="search"
                  label={t("common.search")}
                  onClick={() => openCommandSearch()}
                />
                <Button
                  className="ai-top-btn"
                  label={t("agent.railAgent")}
                  onClick={() => {
                    setFocusMode(false);
                    setContextTab("agent");
                    if (matchMedia("(max-width:699px)").matches) setSheet((prev) => !prev);
                    else setContextClosed((prev) => (contextTab === "agent" ? !prev : false));
                  }}
                >
                  <Icon name="spark" /> {t("agent.tabLabel")}
                </Button>
                <Button
                  className="icon"
                  icon="panelRight"
                  data-context-toggle="true"
                  label={t("topbar.toggleInspector")}
                  aria-expanded={matchMedia("(max-width:699px)").matches ? sheet : !contextClosed}
                  onClick={() =>
                    matchMedia("(max-width:699px)").matches
                      ? setSheet((prev) => !prev)
                      : setContextClosed((prev) => !prev)
                  }
                />
                <Menu.Root>
                  <Menu.Trigger className="btn icon" aria-label={t("topbar.pageMenuLabel")}>
                    <Icon name="more" />
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content
                      className="pop page-style-menu"
                      align="end"
                      onCloseAutoFocus={(e) => {
                        if (!titleFocus.current) return;
                        e.preventDefault();
                        titleFocus.current = false;
                        requestAnimationFrame(() => document.getElementById("note-title")?.focus());
                      }}
                    >
                      <div
                        className="style-font-grid"
                        role="group"
                        aria-label={t("notion.styleHeading")}
                      >
                        {(
                          [
                            ["sans", t("notion.fontSans")],
                            ["serif", t("notion.fontSerif")],
                            ["mono", t("notion.fontMono")],
                          ] as const
                        ).map(([f, label]) => (
                          <button
                            key={f}
                            type="button"
                            className={"style-font-card" + (pageFont === f ? " active" : "")}
                            data-font={f}
                            onClick={() => setPageFont(f)}
                          >
                            <span className="ag">Ag</span>
                            <span>{label}</span>
                          </button>
                        ))}
                      </div>
                      <div className="style-toggle-row">
                        <span>{t("notion.smallText")}</span>
                        <Switch.Root
                          className="switch"
                          checked={smallText}
                          aria-label={t("notion.smallText")}
                          onCheckedChange={setSmallText}
                        />
                      </div>
                      <div className="style-toggle-row">
                        <span>{t("notion.fullWidth")}</span>
                        <Switch.Root
                          className="switch"
                          checked={fullWidth}
                          aria-label={t("notion.fullWidth")}
                          onCheckedChange={setFullWidth}
                        />
                      </div>
                      <div className="style-toggle-row">
                        <span>{t("notion.continuous")}</span>
                        <Switch.Root
                          className="switch"
                          checked={continuous}
                          aria-label={t("notion.continuous")}
                          onCheckedChange={setContinuous}
                        />
                      </div>
                      <hr />
                      <Menu.Item
                        className="it"
                        disabled={!note?.id}
                        onSelect={safe(() => copyPageDeepLink(note?.id))}
                      >
                        <Icon name="link" /> {t("share.copyPageLink")}
                      </Menu.Item>
                      <Menu.Item
                        className="it"
                        disabled={!note?.id}
                        onSelect={() => note?.id && togglePin(note.id)}
                      >
                        <Icon name="pin" />{" "}
                        {note?.id && pinned.has(note.id)
                          ? t("pageActions.unpinPage")
                          : t("pageActions.pinSession")}
                      </Menu.Item>
                      <Menu.Item
                        className="it"
                        disabled={!note?.id || !canEditWorkspace}
                        onSelect={() => note?.id && createSubpage(note.id)}
                      >
                        <Icon name="plus" /> {t("pageActions.createSubpage")}
                      </Menu.Item>
                      <Menu.Item
                        className="it"
                        disabled={!note?.id || !canEditWorkspace}
                        onSelect={safe(() => note?.id && duplicatePage(note.id))}
                      >
                        <Icon name="copy" /> {t("notion.duplicatePage")}
                      </Menu.Item>
                      <Menu.Item
                        className="it"
                        disabled={!note?.id || workspaceRole !== "owner"}
                        onSelect={() => {
                          const summary = note?.id ? visibleNotes.get(note.id) : null;
                          if (summary) setMoveTarget(summary);
                        }}
                      >
                        <Icon name="folder" /> {t("pageActions.movePage")}
                      </Menu.Item>
                      <Menu.Item
                        className="it"
                        onSelect={() => openShareModal(note?.id ? "note" : "workspace")}
                      >
                        <Icon name="lock" /> {t("share.sharePageAction")}
                      </Menu.Item>
                      {note?.id && (
                        <Menu.Item
                          className="it del"
                          onSelect={safe(async () => {
                            if (!confirm(t("dialogs.confirmDelete"))) return;
                            await api("/notes/" + note.id, {
                              method: "DELETE",
                              body: { rev: note.rev },
                            });
                            setNote(null);
                            setRawState("");
                            setDirty(false);
                            await refresh();
                          })}
                        >
                          <Icon name="trash" /> {t("pageActions.deletePage")}
                        </Menu.Item>
                      )}
                    </Menu.Content>
                  </Menu.Portal>
                </Menu.Root>
              </div>
              {conflict && note && (
                <div className="banner" role="alert">
                  <p>{t("editor.conflictBanner")}</p>
                  <Button
                    className="line"
                    onClick={() => {
                      setNote({
                        ...note,
                        id: null,
                        title: note.title + t("editor.conflictCopySuffix"),
                        rev: 0,
                      });
                      setConflict(false);
                      setDirty(true);
                    }}
                  >
                    {t("editor.saveAsCopy")}
                  </Button>
                </div>
              )}
              {view === "graph" ? (
                <ObsidianGraph
                  graph={graph}
                  notes={notes}
                  activeNoteId={note?.id}
                  mode="global"
                  onOpenNote={safe(openNote)}
                  onCloseFull={() => setView("doc")}
                />
              ) : view === "database" && activeDatabase ? (
                <DatabaseView
                  api={api}
                  detail={activeDatabase}
                  canEdit={canEditWorkspace}
                  onReload={(id, page) => openDatabase(id, page, true)}
                  onDeleteDatabase={removeDatabase}
                  onOpenRowPage={async (nid) => {
                    await refresh();
                    await openNote(nid);
                  }}
                  onNotify={notify}
                />
              ) : designing ? (
                <DesignSystem
                  mode={theme === "dark" ? "dark" : "light"}
                  preset={preset}
                  onMode={setTheme}
                  onPreset={setPreset}
                />
              ) : !note ? (
                <div className="scroll">
                  <div className="page">
                    <h1>{t("editor.emptyHeading")}</h1>
                    <p className="none">{t("editor.emptyDescription")}</p>
                    <Button className="pri" icon="plus" onClick={create}>
                      {t("sidebar.newPage")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="scroll">
                  <PageCoverBanner
                    cover={note.cover}
                    canEdit={canEditWorkspace}
                    onChangeCover={(cover) => void safe(() => updateMeta({ cover }))()}
                  />
                  <div
                    className="page"
                    data-font={pageFont}
                    data-small-text={smallText ? "true" : undefined}
                    data-full-width={fullWidth ? "true" : undefined}
                  >
                    {pageHeading()}
                    <div className="m3-editor-modes">
                      <Segment
                        value={mode}
                        onChange={changeMode}
                        label={lang === "ko" ? "편집 모드" : "Editing mode"}
                        items={[
                          ["block", lang === "ko" ? "편집기" : "Editor"],
                          ["source", lang === "ko" ? "원문" : "Source"],
                          ["split", lang === "ko" ? "분할" : "Split"],
                          ["preview", lang === "ko" ? "미리보기" : "Preview"],
                        ]}
                      />
                    </div>
                    {mode === "block" ? (
                      <Blocks
                        key={note.id || "new"}
                        documentKey={note.id || "new"}
                        raw={raw}
                        setRaw={setRaw}
                        api={api}
                        onSection={setSection}
                      />
                    ) : mode === "source" ? (
                      sourceEditor
                    ) : mode === "split" ? (
                      <div className="m3-source-split">
                        {sourceEditor}
                        <div
                          className="md m3-preview"
                          lang=""
                          dangerouslySetInnerHTML={{ __html: preview }}
                        />
                      </div>
                    ) : (
                      <div
                        className="md m3-preview"
                        lang=""
                        dangerouslySetInnerHTML={{ __html: preview }}
                      />
                    )}
                    <SubpageStrip
                      childrenNotes={childNotes}
                      canEdit={canEditWorkspace}
                      onOpen={safe(openNote)}
                      onAddSubpage={() => note.id && createSubpage(note.id)}
                    />
                  </div>
                </div>
              )}
              <div className="status" hidden={designing}>
                <span>{t("statusBar.bytes", { count: new TextEncoder().encode(raw).length })}</span>
                <span>
                  {note?.id ? t("editor.revision", { rev: note.rev }) : t("statusBar.newPage")}
                </span>
                <span>
                  {status?.jobs.length
                    ? t("statusBar.indexQueue", { count: status.jobs.length })
                    : t("statusBar.indexUpToDate")}
                </span>
                {pluginWordCount && note && (
                  <span className="status-stats">
                    <span>{t("plugins.statsBacklinks", { count: backlinks.length })}</span>
                    <span>{t("plugins.statsWords", { count: markdownStats.words })}</span>
                    <span>{t("plugins.statsChars", { count: markdownStats.chars })}</span>
                    <span className="keep">
                      {t("plugins.statsReadMin", { minutes: markdownStats.readingMinutes })}
                    </span>
                  </span>
                )}
              </div>
            </>
          )}
        </main>
        <aside id="context" aria-label={t("context.asideLabel")}>
          <SidebarResize width={contextWidth} onChange={setContextWidth} side="right" />
          {!compactSettings && view !== "agent" && !contextClosed && context()}
        </aside>
      </div>
      <Modal
        open={drawer}
        onOpenChange={setDrawer}
        title={t("sidebar.drawerTitle")}
        className="drawer"
      >
        {navigation("drawer")}
      </Modal>
      <Modal
        open={sheet && compactSettings && view !== "agent"}
        onOpenChange={setSheet}
        title={t("context.sheetTitle")}
        onCloseFocus={() => (pendingToc.current ? focusTocSelection() : false)}
        className="sheet"
      >
        {context()}
      </Modal>
      <Modal
        open={searchOpen}
        onOpenChange={setSearchOpen}
        title={t("search.modalTitle")}
        className="search"
      >
        <CommandSearch
          key={`${workspaceId}:${clearEpoch.current}:${searchRequest}`}
          api={api}
          notes={notes}
          language={lang}
          labels={{
            copyRag: t("rag.copySearchContext"),
            lexical: t("search.matchLexical"),
            vector: t("search.matchVector"),
            graph: t("search.matchGraph"),
          }}
          seed={{ query, mode: searchMode, scope: query ? "content" : "pages" }}
          getContextKey={() =>
            `${workspaceIdRef.current}:${contextEpoch.current}:${state.current.note?.id ?? ""}`
          }
          revalidateContext={validateSearchContext}
          enableRagCopy
          formatError={formatError}
          onOpen={openInspectedNote}
          onClose={() => setSearchOpen(false)}
          onAccessDenied={clearContext}
          onUnavailable={forgetUnavailableNote}
          onCopied={notify}
          searchIcon={<Icon name="search" />}
          closeIcon={<Icon name="x" />}
        />
      </Modal>
      <Modal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        title={t("settings.modalTitle")}
        className="dlg settings-dlg"
      >
        <Tabs.Root
          className="settings-layout"
          orientation={compactSettings ? "horizontal" : "vertical"}
          value={settingsTab}
          onValueChange={(v) => setSettingsTab(v as typeof settingsTab)}
        >
          <aside className="settings-nav">
            <div className="settings-profile">
              <span className="settings-avatar" aria-hidden="true">
                {(user?.display_name || user?.username || "G").slice(0, 1).toUpperCase()}
              </span>
              <div>
                <b>{user?.display_name || user?.username || t("common.account")}</b>
                <span>{activeWorkspaceName}</span>
              </div>
            </div>
            <Tabs.List className="settings-tabs" aria-label={t("settings.tabsLabel")}>
              <span className="settings-group">{t("common.account")}</span>
              <Tabs.Trigger value="general">
                <Icon name="gear" />
                {t("settings.tabGeneral")}
              </Tabs.Trigger>
              <span className="settings-group">{t("sidebar.workspaceRoot")}</span>
              <Tabs.Trigger value="organization">
                <Icon name="auto" />
                {t("settings.tabOrganization")}
              </Tabs.Trigger>
              <Tabs.Trigger value="agent">
                <Icon name="spark" />
                {t("agent.settingsTab")}
              </Tabs.Trigger>
              <Tabs.Trigger value="mcp">
                <Icon name="plugin" />
                {t("settings.tabMcp")}
              </Tabs.Trigger>
              {user?.is_admin && (
                <Tabs.Trigger value="admin">
                  <Icon name="lock" />
                  {t("settings.tabAdmin")}
                </Tabs.Trigger>
              )}
            </Tabs.List>
          </aside>
          <div className="settings-detail">
            <header>
              <h2>
                {
                  {
                    general: t("settings.tabGeneral"),
                    organization: t("settings.tabOrganization"),
                    agent: t("agent.settingsTab"),
                    mcp: t("settings.tabMcp"),
                    admin: t("settings.tabAdmin"),
                  }[settingsTab]
                }
              </h2>
              <Button
                className="icon"
                icon="x"
                label={t("common.close")}
                onClick={() => setSettingsOpen(false)}
              />
            </header>
            <Tabs.Content value="general" className="settings-tab-body">
              <div className="set">
                <Icon name="remote" />
                <div>
                  <b>{t("language.label")}</b>
                  <p>{t("language.description")}</p>
                </div>
                <div className="lang-seg">
                  <Segment
                    value={lang}
                    onChange={(value) => void setLanguage(value as Language)}
                    label={t("language.switchAriaLabel")}
                    items={[
                      ["ko", t("language.ko")],
                      ["en", t("language.en")],
                    ]}
                  />
                </div>
              </div>
              <div className="set">
                <Icon name={theme === "dark" ? "moon" : "sun"} />
                <div>
                  <b>{t("settings.appearanceHeading")}</b>
                  <p>{t("settings.appearanceDescription")}</p>
                </div>
                <Button
                  className="line"
                  icon={theme === "dark" ? "sun" : "moon"}
                  onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                >
                  {theme === "dark" ? t("theme.useLight") : t("theme.useDark")}
                </Button>
              </div>
              <div className="set">
                <Icon name="import" />
                <div>
                  <b>{t("settings.dataHeading")}</b>
                  <p>{t("settings.dataDescription")}</p>
                </div>
                <div className="settings-inline-actions">
                  <Button
                    className="line"
                    icon="import"
                    onClick={() => document.getElementById("file")?.click()}
                  >
                    {t("common.import")}
                  </Button>
                  <a
                    className="btn line ws-link-btn"
                    href={
                      workspaceId
                        ? `/api/export?workspace=${encodeURIComponent(workspaceId)}`
                        : undefined
                    }
                  >
                    <Icon name="export" />
                    {t("common.export")}
                  </a>
                </div>
              </div>
            </Tabs.Content>

            <Tabs.Content value="organization" className="settings-tab-body">
              <div className="set">
                <Icon name="device" />
                <div>
                  <b>{t("settings.localTitle")}</b>
                  <p>{t("settings.localDescription")}</p>
                </div>
                <Switch.Root
                  className="switch"
                  checked={policy.enabled}
                  aria-label={t("settings.localTitle")}
                  onCheckedChange={safe(toggleLocal)}
                />
              </div>
              <div className="set">
                <Icon name="remote" />
                <div>
                  <b>{t("settings.jevTitle")}</b>
                  <p>
                    {jev?.configured
                      ? t("settings.jevConfiguredDescription")
                      : t("settings.jevUnavailableDescription")}
                  </p>
                </div>
                <Switch.Root
                  className="switch"
                  checked={!!jev?.enabled}
                  aria-label={t("settings.jevTitle")}
                  disabled={!jev?.configured}
                  onCheckedChange={safe(async (enabled: boolean) => {
                    if (!jev) return;
                    setJev(
                      await api("/jev/settings", {
                        method: "POST",
                        body: { enabled, rev: jev.rev },
                      }),
                    );
                  })}
                />
              </div>
              <div className="set sub">
                <Icon name="lock" />
                <div>
                  <b>{t("settings.privateEgressTitle")}</b>
                  <p>{t("settings.privateEgressDescription")}</p>
                </div>
                <Switch.Root
                  className="switch"
                  checked={!!jev?.sources?.find((s) => s.source_id === "local-wiki")?.enabled}
                  disabled={!jev?.enabled || !jev?.configured}
                  aria-label={t("settings.privateEgressTitle")}
                  onCheckedChange={safe(async (enabled) => {
                    if (enabled && !confirm(t("dialogs.confirmJevEgress"))) return;
                    const src = jev?.sources.find((s) => s.source_id === "local-wiki");
                    if (!src) return;
                    setJev(
                      await api<JevPolicy>("/jev/sources/local-wiki", {
                        method: "POST",
                        body: {
                          enabled,
                          rev: src.rev,
                          confirm: "ALLOW_SOURCE_EGRESS",
                        },
                      }),
                    );
                  })}
                />
              </div>
              <h3>{t("settings.derivedHeading")}</h3>
              {annotations?.derived && (
                <>
                  <p className="none">
                    {t("settings.derivedHeaderMeta", {
                      provider: annotations.derived.provider,
                      applied: new Date(annotations.derived.applied).toLocaleString(i18n.language),
                      ruleVersion: annotations.derived.rule_version,
                    })}
                  </p>
                  {(
                    [
                      ["tags", annotations.derived.tags],
                      ["categories", annotations.derived.categories],
                    ] as ["tags" | "categories", string[]][]
                  ).flatMap(([kind, values]) =>
                    values.map((value) => (
                      <div className="log" key={kind + value}>
                        <Icon name="auto" />
                        <div>
                          <b>{value}</b>
                          <p>
                            {t("settings.derivedSignalNote", {
                              rev: annotations.derived?.source_rev ?? 0,
                            })}
                          </p>
                          <div className="acts">
                            <Button onClick={safe(() => undoDerived(kind, value))}>
                              {t("settings.undoDerived")}
                            </Button>
                            <Button onClick={safe(() => override(kind, value))}>
                              {t("settings.overrideDerived")}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )),
                  )}
                  {annotations.related.map((r) => (
                    <div className="log" key={r.target}>
                      <Icon name="links" />
                      <div>
                        <b>
                          {notes.find((n) => n.id === r.target)?.title ||
                            t("settings.relatedDefaultTitle")}
                        </b>
                        <p>{t("settings.relatedSignalNote", { provider: r.provider })}</p>
                        <Button onClick={safe(() => undoDerived("related", r.target))}>
                          {t("settings.undoDerived")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </>
              )}
              {!annotations?.derived && <p className="none">{t("settings.noDerivedChanges")}</p>}
              {note?.id && annotations && (
                <form
                  className="manual-fields"
                  onSubmit={safe(async (e: React.FormEvent<HTMLFormElement>) => {
                    e.preventDefault();
                    setAnnotations(
                      await api<Annotations>("/notes/" + note.id + "/annotations", {
                        method: "PUT",
                        body: {
                          ...annotations.manual,
                          tags: manualTags
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                          categories: manualCategory
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                        },
                      }),
                    );
                    await refresh();
                    notify(t("toasts.manualTagsAndCategoriesPreserved"));
                  })}
                >
                  <h3>{t("settings.manualHeading")}</h3>
                  <label>
                    {t("settings.manualTagsLabel")}
                    <input
                      className="field"
                      aria-label={t("settings.manualTagsAriaLabel")}
                      value={manualTags}
                      onChange={(e) => setManualTags(e.target.value)}
                    />
                  </label>
                  <label>
                    {t("settings.manualCategoriesLabel")}
                    <input
                      className="field"
                      aria-label={t("settings.manualCategoriesAriaLabel")}
                      value={manualCategory}
                      onChange={(e) => setManualCategory(e.target.value)}
                    />
                  </label>
                  <Button className="line" type="submit">
                    {t("settings.saveManual")}
                  </Button>
                </form>
              )}
              <Button
                className="line"
                onClick={safe(async () => {
                  await api("/reindex", { method: "POST" });
                  notify(t("toasts.reindexRequested"));
                })}
              >
                {t("settings.reindex")}
              </Button>
            </Tabs.Content>

            <Tabs.Content value="agent" className="settings-tab-body">
              <AgentSettingsSection
                desktopOwner={Boolean(user?.is_admin)}
                key={workspaceId}
                onSaved={() => setAgentSettingsVersion((v) => v + 1)}
                api={api}
                isOwner={workspaceRole === "owner"}
                onNotify={notify}
              />
            </Tabs.Content>

            <Tabs.Content value="mcp" className="settings-tab-body">
              <McpTokensSection
                api={api}
                notes={notes}
                sharedNotes={sharedNotes}
                onNotify={notify}
              />
            </Tabs.Content>

            {user?.is_admin && (
              <Tabs.Content value="admin" className="settings-tab-body">
                <AdminAuthSection
                  api={api}
                  onNotify={notify}
                  onSignupChanged={(enabled) => setSignupEnabled(enabled)}
                />
              </Tabs.Content>
            )}
          </div>
        </Tabs.Root>
      </Modal>
      <Modal
        open={shareOpen}
        onOpenChange={setShareOpen}
        title={t("share.modalTitle")}
        className="dlg share-dlg"
      >
        <SharePanel
          api={api}
          note={note}
          workspaceId={workspaceId}
          defaultScope={shareDefaultTab}
          workspaceRole={workspaceRole}
          onNotify={notify}
          onClose={() => setShareOpen(false)}
        />
      </Modal>
      <Modal
        open={!!moveTarget}
        onOpenChange={(open) => !open && setMoveTarget(null)}
        title={t("pageActions.movePageTitle")}
      >
        {moveTarget && (
          <MovePagePanel
            note={moveTarget}
            notes={notes}
            workspaceName={activeWorkspaceName}
            onMove={(parentId) => moveNote(moveTarget.id, parentId)}
            onClose={() => setMoveTarget(null)}
          />
        )}
      </Modal>
      <Modal
        open={wikiLinkOpen}
        onOpenChange={setWikiLinkOpen}
        title={t("notion.wikiLinkPickerTitle")}
      >
        <WikiLinkPickerPanel
          notes={notes}
          currentId={note?.id}
          onSelect={insertWikiLinkToNote}
          onClose={() => setWikiLinkOpen(false)}
        />
      </Modal>
      <Modal
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        title={t("palette.modalTitle")}
        className="dlg palette-dlg"
      >
        <CommandPalettePanel
          mode={paletteMode}
          notes={notes}
          commands={paletteCommands}
          onOpenNote={safe(openNote)}
          onCreateNote={(title) => {
            startNote(title);
          }}
          onClose={() => setPaletteOpen(false)}
        />
      </Modal>
      <Modal
        open={createDbOpen}
        onOpenChange={setCreateDbOpen}
        title={t("database.createModalTitle")}
      >
        <CreateDatabasePanel onCreate={createNewDatabase} onClose={() => setCreateDbOpen(false)} />
      </Modal>
      <Modal
        open={marketplaceOpen}
        onOpenChange={setMarketplaceOpen}
        title={t("plugins.marketplaceTitle")}
        className="dlg mp-dlg"
      >
        <PluginMarketplacePanel
          api={api}
          canEdit={canEditWorkspace}
          onPluginsChanged={reloadInstalledPlugins}
          onNotify={notify}
          onClose={() => setMarketplaceOpen(false)}
        />
      </Modal>
      {focusMode && (
        <Button className="line focus-exit-pill" onClick={() => setFocusMode(false)}>
          {t("plugins.focusExitButton")}
        </Button>
      )}
      <input
        id="file"
        type="file"
        accept=".md,.zip"
        hidden
        onChange={safe((e: React.ChangeEvent<HTMLInputElement>) => upload(e.target.files?.[0]))}
      />
      <div id="toast" role="status" aria-live="polite">
        {toast && (
          <div>
            <span>{toast}</span>
          </div>
        )}
      </div>
    </>
  );
}
