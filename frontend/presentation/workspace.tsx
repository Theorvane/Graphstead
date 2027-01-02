import { collectionRequests } from "../application/collection-requests";
import { ContentIcon, collectionIcon } from "./content-icon";
import type { Collection } from "../contracts/collections";
import type { CoverResolveEntry, CoverTarget } from "../contracts/covers";
import { createCollectionsClient } from "../adapters/web/collections-client";
import { createCoversClient } from "../adapters/web/covers-client";
import { createNoteTemplatesClient } from "../adapters/web/note-templates-client";
import { createPropertiesClient } from "../adapters/web/properties-client";
import type { NoteTemplateDetail } from "../contracts/note-templates";
import {
  noteToTemplateDraft,
  type SaveAsTemplateDraft,
  resolvedBrowserTimeZone,
} from "../domain/note-templates";
import { freshTemplateRequestId } from "../application/note-template-commands";
import {
  coverRequestGuard,
  coverTargetKey,
  freshCoverRequestId,
  resolveCoverEntries,
} from "../application/cover-requests";
import { coverErrorKey, isCoverHandle } from "../domain/cover";
import * as MD from "../domain/markdown";
import {
  buildHeadingOutline,
  computeFocusSubtree,
  emptyHeadingViewState,
  exitFocusSubtree,
  pruneFoldState,
  refreshFocusSubtree,
  revealLineInFoldState,
  revealOffsetInFoldState,
  toggleFold,
  type FocusSnapshot,
  type FoldState,
  type HeadingEntry,
  type HeadingViewState,
} from "../domain/heading-outline";
import {
  accessFailure,
  citationLink,
  linkAction,
  losesContext,
  unresolvedTitle,
} from "./note-navigation";
import type {
  AcceptShareResponse,
  AdoptionConfirmRequest,
  AdoptionPreviewMode,
  AdoptionPreviewRequest,
  AdoptionPreviewResponse,
  AgentActionType,
  Annotations,
  Backlink,
  Citation,
  ClientFactory,
  DerivedArtifact,
  EditorDocument,
  Graph,
  HeadingAnchorResult,
  InstalledPlugin,
  JevPolicy,
  MeetingAdoptionCommitResult,
  Note,
  NotePermissions,
  NoteSummary,
  Policy,
  ProposalAppliedTarget,
  SharedNoteSummary,
  Status,
  UserProfile,
  WikiClient,
  WorkspaceSummary,
} from "../contracts/wiki";
import type { Update } from "../domain/editor-state";
import { isComposing, errorMessage } from "./events";
import React, { useEffect, useLayoutEffect, useRef, useState, useReducer, useMemo } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import * as Toggle from "@radix-ui/react-toggle-group";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as ContextMenu from "@radix-ui/react-context-menu";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import { setNonce } from "get-nonce";
setNonce(document.querySelector<HTMLMetaElement>("meta[name=style-nonce]")?.content || "");
import { CommandSearch, type Mode as SearchMode } from "./command-search";
import { KnowledgeSection } from "./knowledge-section";
import type { AdoptionConfirmOutcome } from "./knowledge-adoption-preview";
import { Blocks as RowBlocks } from "./blocks";
import {
  Blocks as ContinuousBlocks,
  editorBlockChildren,
  editorSourceBlocks,
} from "./continuous-blocks";
import { resetNoteScroll } from "./note-scroll";
import { SectionBacklinksPanel } from "./section-links";
import { sectionLinksCopy, sectionLinksText } from "./section-links-copy";
import { utf8ByteOffsetToStringOffset } from "../domain/section-links";
import { isCanonicalSectionUuid } from "../contracts/wiki.ts";
import { SidebarResize } from "./sidebar-resize";
import { SharePanel } from "./share-modal";
import { PublicShareView } from "./public-share-view";
import { ObsidianGraph } from "./obsidian-graph";
import { CommandPalettePanel, type PaletteCommand } from "./command-palette";
import { PluginMarketplacePanel } from "./plugin-marketplace";
import { AgentPanel, AgentSettingsSection, useAgentChat } from "./agent-panel";
import { useChatSessions } from "./use-chat-sessions";
import { CollectionSidebar } from "./collections/collection-sidebar";
import { CollectionWorkspace } from "./collections/collection-workspace";
import { CreateCollectionPanel } from "./collections/create-collection";
import { NewPageMenu } from "./note-templates/new-page-menu";
import {
  SaveTemplateDialog,
  TemplateManager,
  TemplateTitleDialog,
  isAmbiguousTemplateError,
  templateErrorCode,
  templateErrorText,
} from "./note-templates/template-manager";
import { NotePropertiesStrip } from "./properties/note-properties-strip";
import { subscribeWorkspaceSync } from "../adapters/web/workspace-sync";
import {
  BUILTIN_TEMPLATES,
  buildStructuredRagPrompt,
  collectWorkspaceTags,
  countMarkdownStats,
  renderTemplateString,
} from "./plugin-runtime";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { MovePagePanel } from "./move-page-modal";
import { CoverPicker, type CoverApplyResult } from "./cover-picker";
import { IconPickerMenu, PageCoverBanner, type ResolvedPageCover } from "./page-cover";
import { DesignSystem, useThemePreset } from "./design-system";
import { SubpageStrip, WikiLinkPickerPanel } from "./wikilink-picker";
import { AdminAuthSection, McpTokensSection } from "./admin-mcp-sections";
import { TrashPanel } from "./trash-dialog";
import { VersionHistoryPanel, type VersionSnapshot } from "./version-history";
import { useShareScope } from "./use-share-scope";
import { PageActionsDialog } from "./page-actions-dialog";
import {
  resolvePageActions,
  type PageActionContext,
  type PageActionId,
  type PageActionSurface,
  type PageActionTargetKind,
} from "../domain/page-actions";
import { validatePermissions } from "../domain/share-scope";
import { useNavigation } from "./use-navigation";
import { NavigationSettingsSection } from "./navigation-settings";
import { SettingsSearch } from "./settings-search";
import { EmbeddingSettingsSection } from "./embedding-settings";
import { VoiceSettingsSection } from "./voice-settings";
import { VoiceDictation } from "./voice-dictation";
import { clearMeetingAdoptionUncertainty } from "./meeting-recording";
import { AwarenessSettingsSection } from "./awareness-settings";
import { AwarenessOverlay } from "./awareness-overlay";
import { useAwareness, useAwarenessSettings } from "./use-awareness";
import { MAX_PINNED_NOTES, RECENT_PREVIEW_COUNT } from "../domain/navigation";
import {
  closeOtherSessionTabs,
  closeSessionTab,
  dropClosedTabId,
  emptySessionTabs,
  openSessionTab,
  popReopenTabId,
  pruneSessionTabs,
  togglePinSessionTab,
  type SessionTabsState,
} from "../domain/session-tabs";
import type { SectionId } from "../contracts/wiki";
import type { SettingEntry, SettingsCapabilities, SettingsTab } from "../domain/settings-index";
import {
  WorkspaceGeneralSection,
  WorkspacePeopleSection,
  WorkspaceScopeBadge,
} from "./workspace-settings";
import { canReparent, pageRows } from "./page-tree";
import { currentLanguage, setLanguage, type Language } from "./i18n";
import { createWorkspaceService } from "../application/workspace-service";
import { initialEditorState, editorReducer } from "../domain/editor-state";
import { canClearDirty, emptyHistory, recordEdit } from "../domain/document";
const EDITOR_SURFACE_STORAGE_KEY = "graphstead-editor-surface-v1";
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
  onEscapeKeyDown,
  title,
  className = "dlg",
  onCloseFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEscapeKeyDown?: (e: KeyboardEvent) => void;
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
            onEscapeKeyDown?.(e);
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
function chosenAwarenessDisplayName(user: UserProfile | null): string | null {
  const displayName = typeof user?.display_name === "string" ? user.display_name.trim() : "";
  if (!displayName) return null;
  const username = typeof user?.username === "string" ? user.username.trim().toLowerCase() : "";
  if (!username) return displayName;
  const localPart = username.includes("@") ? username.slice(0, username.indexOf("@")).trim() : "";
  const normalized = displayName.toLowerCase();
  if (normalized === username || (localPart !== "" && normalized === localPart)) return null;
  return displayName;
}
function validateAdoptionArtifacts(value: unknown): DerivedArtifact[] | null {
  if (!Array.isArray(value)) return null;
  const artifacts: DerivedArtifact[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const payload = record.payload;
    if (
      typeof record.id !== "string" ||
      !record.id.trim() ||
      typeof record.version !== "number" ||
      !Number.isInteger(record.version) ||
      record.version < 1 ||
      typeof record.kind !== "string" ||
      !record.kind.trim() ||
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      typeof (payload as Record<string, unknown>).title !== "string"
    ) {
      return null;
    }
    artifacts.push(record as unknown as DerivedArtifact);
  }
  return artifacts;
}

function scrollToHeadingInBlocks(raw: string, offset: number) {
  let match = document.querySelector<HTMLElement>(`#blocks .blk[data-start="${offset}"]`);
  for (const segment of document.querySelectorAll<HTMLElement>("#blocks [data-segment-index]")) {
    const start = Number(segment.dataset.sourceStart);
    const end = Number(segment.dataset.sourceEnd);
    if (offset < start || offset >= end) continue;
    const editor = segment.querySelector<HTMLElement>(".milkdown .editor");
    if (segment.dataset.kind === "raw") {
      match = segment;
    } else if (editor) {
      const blocks = editorSourceBlocks(editor, raw.slice(start, end));
      const index = blocks?.findIndex((block) => block && start + block.from === offset) ?? -1;
      match = editorBlockChildren(editor)[index];
    }
    break;
  }
  if (!match && offset === 0)
    match = document.querySelector<HTMLElement>(
      "#blocks .milkdown .editor > :first-child, #blocks .raw-segment, #blocks .blk",
    );
  if (!match?.getClientRects().length) return false;
  match.scrollIntoView({ behavior: "auto", block: "center" });
  return true;
}

// Mirror app/chunking.py: occurrence counts include hidden headings.
function citationTarget(outline: readonly HeadingEntry[], raw: string, anchor: string) {
  // Closed frontmatter may contain YAML comments that look like ATX headings.
  const lines = raw.split(/\r\n?|\n/);
  const metadataEnd =
    lines[0].trim() === "---"
      ? lines.findIndex((line, i) => i > 0 && ["---", "..."].includes(line.trim()))
      : -1;
  const headings =
    metadataEnd < 0 ? outline : outline.filter((entry) => entry.lineStart > metadataEnd);
  const needle = anchor.replace(/^#/, "").normalize("NFC").toLowerCase();
  if (needle === "introduction" && headings[0]?.lineStart !== 0)
    return {
      lineStart: 0,
      startOffset: 0,
      endOffset: headings[0]?.startOffset ?? raw.length,
      bodyStartOffset: 0,
    };
  const counts = new Map<string, number>();
  for (const entry of headings) {
    const base =
      entry.text
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, "")
        .trim()
        .replaceAll(" ", "-") || "section";
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    if (needle === (count ? `${base}-${count}` : base)) return entry;
  }
  return null;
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
    [draftNonce, setDraftNonce] = useState<string | null>(null),
    [pageCoverPickerOpen, setPageCoverPickerOpen] = useState(false),
    [pageCoverResolved, setPageCoverResolved] = useState<{
      key: string;
      entry: CoverResolveEntry;
    } | null>(null),
    [pendingInviteToken, setPendingInviteToken] = useState<string | null>(null),
    [workspaceRole, setWorkspaceRole] = useState<"owner" | "editor" | "viewer" | null>(null),
    [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]),
    [sharedNotes, setSharedNotes] = useState<SharedNoteSummary[]>([]),
    [sharedClosed, setSharedClosed] = useState(true),
    [shareOpen, setShareOpen] = useState(false),
    [shareDefaultScope, setShareDefaultScope] = useState<"note" | "workspace">("note"),
    [shareInitialTab, setShareInitialTab] = useState<"share" | "publish">("share"),
    [shareRefreshKey, setShareRefreshKey] = useState(0),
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
    [sessionTabs, setSessionTabs] = useState<SessionTabsState>(() => emptySessionTabs()),
    [recentAllOpen, setRecentAllOpen] = useState(false),
    [clearEpochNum, setClearEpochNum] = useState(0),
    [settingsSearchQuery, setSettingsSearchQuery] = useState(""),
    [settingsSearchComposing, setSettingsSearchComposing] = useState(false),
    [pendingSettingJump, setPendingSettingJump] = useState<{
      id: string;
      tab: SettingsTab;
      nestedTab?: "members" | "groups";
      serial: number;
    } | null>(null),
    [peopleSubTabReq, setPeopleSubTabReq] = useState<{
      tab: "members" | "groups";
      serial: number;
    } | null>(null),
    [collections, setCollections] = useState<Collection[]>([]),
    [collectionsError, setCollectionsError] = useState<string | null>(null),
    [collectionCursor, setCollectionCursor] = useState<{
      seq: number;
      offset: number;
    } | null>(null),
    [collectionsLoading, setCollectionsLoading] = useState(false),
    [activeCollection, setActiveCollection] = useState<Collection | null>(null),
    [collectionEntryView, setCollectionEntryView] = useState<{
      viewId?: string | null;
      q?: string;
    }>({}),
    [createCollectionOpen, setCreateCollectionOpen] = useState(false),
    [templateManagerOpen, setTemplateManagerOpen] = useState(false),
    [templateManagerInitialId, setTemplateManagerInitialId] = useState<string | null>(null),
    [templateManagerReturnFocus, setTemplateManagerReturnFocus] = useState<HTMLElement | null>(
      null,
    ),
    [templateRefreshToken, setTemplateRefreshToken] = useState(0),
    [saveTemplateDialog, setSaveTemplateDialog] = useState<{
      draft: SaveAsTemplateDraft;
      returnFocus: HTMLElement | null;
      seedCollections: ReadonlyMap<string, string>;
    } | null>(null),
    [templateTitlePrompt, setTemplateTitlePrompt] = useState<{
      detail: NoteTemplateDetail;
      returnFocus: HTMLElement | null;
    } | null>(null),
    [templateTitleBusy, setTemplateTitleBusy] = useState(false),
    [templateTitleError, setTemplateTitleError] = useState<string | null>(null),
    [templateTitleAmbiguous, setTemplateTitleAmbiguous] = useState(false),
    [agentTrigger, setAgentTrigger] = useState<{
      seq: number;
      action: AgentActionType;
      prompt?: string;
    } | null>(null),
    [settingsTab, setSettingsTab] = useState<SettingsTab>("general"),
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
    [notesAppliedGeneration, setNotesAppliedGeneration] = useState(0),
    [notesRefreshBusy, setNotesRefreshBusy] = useState(false),
    [notesRefreshError, setNotesRefreshError] = useState<string | null>(null),
    [saving, setSaving] = useState(false),
    [composing, setComposing] = useState(false),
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
    [contextClosed, setContextClosed] = useState(true),
    [drawer, setDrawer] = useState(false),
    [sheet, setSheet] = useState(false),
    [searchOpen, setSearchOpen] = useState(false),
    [agentSettingsVersion, setAgentSettingsVersion] = useState(0),
    [voiceSettingsVersion, setVoiceSettingsVersion] = useState(0),
    [voiceInvalidationToken, setVoiceInvalidationToken] = useState(0),
    [voiceNavigationPending, setVoiceNavigationPending] = useState(false),
    [settingsOpen, setSettingsOpen] = useState(false),
    [query, setQuery] = useState(""),
    [searchMode, setSearchMode] = useState<SearchMode>("hybrid"),
    [searchRequest, setSearchRequest] = useState(0),
    [mode, setMode] = useState("block"),
    [noteAccess, setNoteAccess] = useState<{
      key: string;
      state: "idle" | "loading" | "ready" | "error";
      perms: NotePermissions | null;
    }>({ key: "", state: "idle", perms: null }),
    [contextTab, setContextTab] = useState("agent"),
    [adoptionArtifactQuery, setAdoptionArtifactQuery] = useState(""),
    [adoptionArtifacts, setAdoptionArtifacts] = useState<DerivedArtifact[]>([]),
    [adoptionArtifactId, setAdoptionArtifactId] = useState(""),
    [adoptionArtifactVersion, setAdoptionArtifactVersion] = useState(""),
    [adoptionTargetNoteId, setAdoptionTargetNoteId] = useState(""),
    [adoptionMode, setAdoptionMode] = useState<AdoptionPreviewMode>("append"),
    [adoptionSearchState, setAdoptionSearchState] = useState<
      "idle" | "loading" | "ready" | "disabled" | "error"
    >("idle"),
    [adoptionSearchError, setAdoptionSearchError] = useState(""),
    [adoptionPreview, setAdoptionPreview] = useState<AdoptionPreviewResponse | null>(null),
    [adoptionPreviewBusy, setAdoptionPreviewBusy] = useState(false),
    [adoptionPreviewError, setAdoptionPreviewError] = useState(""),
    [adoptionUnavailable, setAdoptionUnavailable] = useState(false),
    [adoptionConfirmPending, setAdoptionConfirmPending] = useState(false),
    [adoptionConfirmOutcome, setAdoptionConfirmOutcome] = useState<AdoptionConfirmOutcome | null>(
      null,
    ),
    [section, setSection] = useState(""),
    [toast, setToast] = useState(""),
    [toastAction, setToastAction] = useState<{ label: string; run: () => void } | null>(null),
    [trashOpen, setTrashOpen] = useState(false),
    [historyTarget, setHistoryTarget] = useState<VersionSnapshot | null>(null),
    [actionsTarget, setActionsTarget] = useState<{
      surface: PageActionSurface;
      targetKind: PageActionTargetKind;
      noteId: string | null;
      rev: number;
      title: string;
      updated: string | null;
      sessionId: string;
      workspaceId: string | null;
      workspaceRole: "owner" | "editor" | "viewer" | null;
      noteWorkspaceId?: string;
      epoch: number;
      serial: number;
      localWorkspace: boolean;
      hasVisibleSummary: boolean;
      initialFocusId: PageActionId | null;
    } | null>(null),
    [actionsPerms, setActionsPerms] = useState<{
      key: string;
      state: "idle" | "loading" | "ready" | "error";
      perms: NotePermissions | null;
    }>({ key: "", state: "idle", perms: null }),
    [actionsPermTick, setActionsPermTick] = useState(0),
    [palettePerms, setPalettePerms] = useState<{
      key: string;
      state: "idle" | "loading" | "ready" | "error";
      perms: NotePermissions | null;
    }>({ key: "", state: "idle", perms: null }),
    [settingsNotePerms, setSettingsNotePerms] = useState<{
      key: string;
      state: "idle" | "loading" | "ready" | "error";
      perms: NotePermissions | null;
    }>({ key: "", state: "idle", perms: null }),
    [moveShortcutSupported, setMoveShortcutSupported] = useState(false),
    [theme, setTheme] = useState(
      () =>
        localStorage.getItem("wiki-theme") ||
        (matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light"),
    ),
    [headingState, setHeadingView] = useState<HeadingViewState>(() => emptyHeadingViewState()),
    [sectionJumpRequest, setSectionJumpRequest] = useState<{
      noteId: string;
      anchorId: string;
      epoch: number;
      attempt: number;
    } | null>(null),
    [sectionJumpTarget, setSectionJumpTarget] = useState<{
      noteId: string;
      epoch: number;
      anchorId: string;
      start: number;
      end: number;
      sectionEnd: number;
      title: string;
    } | null>(null),
    [sectionBacklinksSuppressed, setSectionBacklinksSuppressed] = useState(false);
  const state = useRef<{
      note: EditorDocument | null;
      raw: string;
      dirty: boolean;
    }>({ note: null, raw: "", dirty: false }),
    deepHandled = useRef(false),
    landingConsumedWs = useRef<string | null>(null),
    manualNavDone = useRef(false),
    settingJumpSerial = useRef(0),
    pendingHistory = useRef<{
      workspaceId: string;
      noteId: string;
      version: number | null;
      epoch: number;
    } | null>(null),
    pendingShare = useRef<{
      workspaceId: string;
      noteId: string;
      epoch: number;
    } | null>(null),
    pendingTocAction = useRef<{
      workspaceId: string;
      noteId: string;
      epoch: number;
    } | null>(null),
    pendingCopySource = useRef<{
      workspaceId: string;
      noteId: string;
      epoch: number;
    } | null>(null),
    actionsSerial = useRef(0),
    actionsAbort = useRef<AbortController | null>(null),
    paletteAbort = useRef<AbortController | null>(null),
    settingsNoteAbort = useRef<AbortController | null>(null),
    mutationInFlightRef = useRef(false),
    savingRef = useRef(false),
    conflictRef = useRef(false),
    actionsReturnFocusRef = useRef<HTMLElement | null>(null),
    accountReturnRef = useRef<HTMLElement | null>(null),
    accountMenuHandoffRef = useRef(false),
    drawerSettingsHandoffRef = useRef(false),
    designFocusRef = useRef(false),
    shareOpenRef = useRef(false),
    composingRef = useRef(false),
    jump = useRef<string | null>(null),
    sectionJumpSeq = useRef(0),
    headingOutlineRef = useRef<readonly HeadingEntry[]>([]),
    headingFocusRef = useRef<HeadingViewState["focus"]>(null),
    headingEnterFocusRef = useRef<(headingId: string) => void>(() => {}),
    headingExitFocusRef = useRef<() => void>(() => {}),
    headingCurrentEntryRef = useRef<() => HeadingEntry | null>(() => null),
    toastTimer = useRef<number | undefined>(undefined),
    history = useRef(emptyHistory()),
    titleFocus = useRef(false),
    draftNonceRef = useRef<string | null>(null),
    headingPrevRef = useRef<{ key: string; outline: readonly HeadingEntry[] }>({
      key: "",
      outline: [],
    }),
    pageCoverGuardRef = useRef<ReturnType<typeof coverRequestGuard> | null>(null),
    csrfRef = useRef(csrf),
    workspaceIdRef = useRef(workspaceId),
    contextEpoch = useRef(0),
    clearEpoch = useRef(0),
    notesRefreshSeq = useRef(0),
    notesRequestGenerationRef = useRef(0),
    collectionListSeq = useRef(0),
    selectionReplacementPending = useRef(false),
    pendingCollectionIds = useRef(new Set<string>()),
    templateApplyPending = useRef<{
      key: string;
      requestId: string;
      detail: NoteTemplateDetail;
      title: string;
      timezone: string;
      parentId: string | null;
    } | null>(null),
    templateTitleAttempt = useRef<{
      key: string;
      requestId: string;
      title: string;
      timezone: string;
    } | null>(null),
    saveAsSeqRef = useRef(0),
    saveAsAbortRef = useRef<AbortController | null>(null),
    statusRefreshSeq = useRef(0),
    adoptionSearchSeq = useRef(0),
    adoptionPreviewSeq = useRef(0),
    adoptionContextGenerationRef = useRef(0),
    adoptionConfirmInFlightRef = useRef<object | null>(null),
    adoptionArtifactIdRef = useRef(""),
    adoptionArtifactVersionRef = useRef(""),
    adoptionContextRef = useRef(""),
    dbListSeq = useRef(0),
    dbReplacementPending = useRef(false),
    pendingDatabaseIds = useRef(new Set<string>()),
    source = useRef<HTMLTextAreaElement>(null),
    pendingSourceSelectionRef = useRef<{
      start: number;
      end: number;
      direction: "forward" | "backward" | "none";
    } | null>(null),
    navigationPendingEpochRef = useRef<number | null>(null),
    canEditNoteRef = useRef(false),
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
  draftNonceRef.current = draftNonce;
  adoptionContextRef.current = [csrf ?? "", user?.id ?? "", workspaceId ?? "", note?.id ?? ""].join(
    ":",
  );
  adoptionArtifactIdRef.current = adoptionArtifactId;
  adoptionArtifactVersionRef.current = adoptionArtifactVersion;
  shareOpenRef.current = shareOpen;
  state.current = { note, raw, dirty };
  modeRef.current = mode;
  useLayoutEffect(() => {
    const pending = pendingSourceSelectionRef.current;
    if (!pending) return;
    pendingSourceSelectionRef.current = null;
    if (mode !== "source") return;
    const textarea = source.current;
    if (!textarea) return;
    const max = textarea.value.length;
    const start = Math.min(pending.start, max);
    const end = Math.min(pending.end, max);
    if (textarea.selectionStart !== start || textarea.selectionEnd !== end) {
      try {
        textarea.setSelectionRange(start, end, pending.direction);
      } catch {
        textarea.setSelectionRange(start, end);
      }
    }
  }, [raw, mode]);
  function invalidateVoiceSession() {
    setVoiceInvalidationToken((value) => value + 1);
  }
  function beginVoiceNavigation(epoch: number) {
    invalidateVoiceSession();
    navigationPendingEpochRef.current = epoch;
    setVoiceNavigationPending(true);
  }
  function settleVoiceNavigation(epoch: number) {
    if (epoch !== contextEpoch.current) return;
    if (navigationPendingEpochRef.current !== epoch) return;
    navigationPendingEpochRef.current = null;
    setVoiceNavigationPending(false);
  }
  function clearVoiceNavigationPending() {
    navigationPendingEpochRef.current = null;
    setVoiceNavigationPending(false);
  }
  function notify(text: string, action?: { label: string; run: () => void }) {
    setToast(text);
    setToastAction(action ?? null);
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
  const collectionsClient = useMemo(() => createCollectionsClient(api), [api]);
  const propertiesClient = useMemo(() => createPropertiesClient(api), [api]);
  const coversClient = useMemo(() => createCoversClient(api), [api]);
  const noteTemplatesClient = useMemo(() => createNoteTemplatesClient(api), [api]);
  if (!pageCoverGuardRef.current) pageCoverGuardRef.current = coverRequestGuard();
  function clearDraftNonce() {
    draftNonceRef.current = null;
    setDraftNonce(null);
  }
  function ensureDraftNonce(): string {
    if (draftNonceRef.current) return draftNonceRef.current;
    const nonce = freshCoverRequestId();
    draftNonceRef.current = nonce;
    setDraftNonce(nonce);
    return nonce;
  }
  const pageCoverTarget: CoverTarget | null = !note
    ? null
    : note.id
      ? { kind: "note", id: note.id }
      : draftNonce
        ? { kind: "draft", nonce: draftNonce }
        : null;
  const pageCoverTargetKey = pageCoverTarget ? coverTargetKey(pageCoverTarget) : "";
  const matchingPageCover: ResolvedPageCover | null =
    note &&
    pageCoverResolved &&
    pageCoverResolved.key === pageCoverTargetKey &&
    pageCoverResolved.entry.cover === note.cover
      ? {
          cover: pageCoverResolved.entry.cover,
          credit: pageCoverResolved.entry.credit,
          media: pageCoverResolved.entry.media,
          width: pageCoverResolved.entry.width,
          height: pageCoverResolved.entry.height,
        }
      : null;
  useEffect(() => {
    const guard = pageCoverGuardRef.current;
    if (!guard) return;
    if (!csrf || activeShareToken || !note || !isCoverHandle(note.cover) || !pageCoverTarget) {
      guard.cancel();
      setPageCoverResolved(null);
      return;
    }
    const cover = note.cover;
    const key = pageCoverTargetKey;
    const target = pageCoverTarget;
    const epoch = contextEpoch.current;
    const ws = workspaceIdRef.current;
    const { signal, isCurrent } = guard.start();
    void resolveCoverEntries(coversClient, [{ target, cover }], signal, isCurrent)
      .then((entries) => {
        if (!isCurrent()) return;
        if (epoch !== contextEpoch.current || ws !== workspaceIdRef.current) return;
        const entry = entries.find((item) => item.cover === cover) ?? null;
        setPageCoverResolved(entry ? { key, entry } : null);
      })
      .catch(() => {
        if (isCurrent()) setPageCoverResolved(null);
      });
    return () => guard.cancel();
  }, [
    csrf,
    activeShareToken,
    note?.id,
    note?.cover,
    pageCoverTargetKey,
    workspaceId,
    clearEpochNum,
    coversClient,
  ]);
  useEffect(() => {
    setPageCoverPickerOpen(false);
    setPageCoverResolved(null);
  }, [workspaceId]);
  const agentChat = useAgentChat();
  const chatSessions = useChatSessions({
    api,
    authenticated: Boolean(csrf),
    userId: user?.id ?? "",
    workspaceId,
  });
  const awarenessSettings = useAwarenessSettings({
    api,
    authenticated: Boolean(csrf),
    sessionIdentity: user?.id ?? "",
    workspaceId,
  });
  const agentSurfaceOpen =
    view === "agent" || (contextTab === "agent" && (!contextClosed || sheet));
  const sessionsLoadedKeyRef = useRef("");
  const transcriptResetRef = useRef(0);
  const agentBusyRef = useRef(false);
  agentBusyRef.current = agentChat.running || chatSessions.mutating;
  useEffect(() => {
    const version = chatSessions.transcriptResetVersion;
    if (!version || version === transcriptResetRef.current) return;
    transcriptResetRef.current = version;
    agentChat.setMessages([]);
    agentChat.setExpandedSteps(new Set());
  }, [chatSessions.transcriptResetVersion, agentChat.setMessages, agentChat.setExpandedSteps]);
  useEffect(() => {
    const key = csrf && user?.id && workspaceId ? `${user.id}:${workspaceId}` : "";
    if (!key) {
      sessionsLoadedKeyRef.current = "";
      return;
    }
    if (agentSurfaceOpen && sessionsLoadedKeyRef.current !== key) {
      sessionsLoadedKeyRef.current = key;
      void chatSessions.loadList({ restoreActive: true });
    }
  }, [csrf, user?.id, workspaceId, agentSurfaceOpen, chatSessions.loadList]);
  useEffect(() => {
    const key = csrf && user?.id && workspaceId ? `${user.id}:${workspaceId}` : "";
    if (!key || !agentSurfaceOpen) return;
    const onFocus = () => {
      if (agentBusyRef.current) return;
      void chatSessions.revalidate();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [csrf, user?.id, workspaceId, agentSurfaceOpen, chatSessions.revalidate]);
  const [continuous, setContinuous] = useState(() => {
    try {
      return localStorage.getItem(EDITOR_SURFACE_STORAGE_KEY) !== "legacy-rows";
    } catch {
      return true;
    }
  });
  const notePermissionKey =
    csrf && user?.id && note?.id ? `${user.id}:${workspaceId ?? ""}:${note.id}` : "";
  useEffect(() => {
    if (!notePermissionKey || !note?.id) {
      setNoteAccess({ key: "", state: "idle", perms: null });
      return;
    }
    const noteId = note.id;
    const key = notePermissionKey;
    let disposed = false;
    let controller = new AbortController();
    let requestSeq = 0;
    setNoteAccess({ key, state: "loading", perms: null });
    const load = async (ctrl: AbortController, seq: number) => {
      const current = () => !disposed && !ctrl.signal.aborted && seq === requestSeq;
      try {
        const rawPerm = await api<unknown>(`/notes/${encodeURIComponent(noteId)}/permissions`, {
          signal: ctrl.signal,
        });
        if (!current()) return;
        const valid = validatePermissions(rawPerm, noteId);
        if (!valid || !valid.read) {
          if (!valid && canEditNoteRef.current) window.wikiFlushBlock?.();
          setNoteAccess({ key, state: "error", perms: null });
          return;
        }
        if (canEditNoteRef.current) window.wikiFlushBlock?.();
        setNoteAccess({ key, state: "ready", perms: valid });
      } catch (err) {
        if (!current()) return;
        if (accessFailure(err)) {
          setNoteAccess({ key, state: "error", perms: null });
          clearContext();
          return;
        }
        if (canEditNoteRef.current) window.wikiFlushBlock?.();
        setNoteAccess({ key, state: "error", perms: null });
      }
    };
    const startLoad = () => {
      controller.abort();
      controller = new AbortController();
      const seq = ++requestSeq;
      void load(controller, seq);
    };
    startLoad();
    const refresh = () => {
      if (disposed || document.visibilityState === "hidden") return;
      startLoad();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, 15000);
    return () => {
      disposed = true;
      controller.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      clearInterval(timer);
    };
  }, [api, csrf, notePermissionKey, note?.id]);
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
  const nav = useNavigation({
    api,
    authenticated: Boolean(csrf),
    userId: user?.id ?? "",
    workspaceId,
    workspaceRole,
    clearEpoch: clearEpochNum,
    onAccessLost: () => {
      setWorkspaceRole(null);
      clearContext();
    },
  });
  const pinned = useMemo(() => new Set(nav.prefs.pinned_note_ids), [nav.prefs.pinned_note_ids]);
  function clearAdoptionProposal() {
    adoptionPreviewSeq.current += 1;
    setAdoptionPreview(null);
    setAdoptionPreviewBusy(false);
    setAdoptionPreviewError("");
    setAdoptionConfirmOutcome(null);
    if (!adoptionConfirmInFlightRef.current) setAdoptionConfirmPending(false);
  }
  function resetAdoptionPicker() {
    adoptionSearchSeq.current += 1;
    adoptionPreviewSeq.current += 1;
    adoptionContextGenerationRef.current += 1;
    adoptionArtifactIdRef.current = "";
    adoptionArtifactVersionRef.current = "";
    setAdoptionArtifactQuery("");
    setAdoptionArtifacts([]);
    setAdoptionArtifactId("");
    setAdoptionArtifactVersion("");
    setAdoptionTargetNoteId("");
    setAdoptionMode("append");
    setAdoptionSearchState("idle");
    setAdoptionSearchError("");
    setAdoptionPreview(null);
    setAdoptionPreviewBusy(false);
    setAdoptionPreviewError("");
    setAdoptionUnavailable(false);
    setAdoptionConfirmOutcome(null);
    if (!adoptionConfirmInFlightRef.current) setAdoptionConfirmPending(false);
  }
  useEffect(() => {
    resetAdoptionPicker();
  }, [csrf, user?.id, workspaceId, note?.id]);
  function clearContext() {
    clearMeetingAdoptionUncertainty();
    composingRef.current = false;
    setComposing(false);
    clearDraftNonce();
    setPageCoverPickerOpen(false);
    setPageCoverResolved(null);
    pageCoverGuardRef.current?.cancel();
    resetAdoptionPicker();
    setTrashOpen(false);
    setShareOpen(false);
    setRecentAllOpen(false);
    setSettingsSearchQuery("");
    setPendingSettingJump(null);
    setActionsTarget(null);
    actionsAbort.current?.abort();
    paletteAbort.current?.abort();
    settingsNoteAbort.current?.abort();
    setPalettePerms({ key: "", state: "idle", perms: null });
    setSettingsNotePerms({ key: "", state: "idle", perms: null });
    setShareRefreshKey((k) => k + 1);
    pendingHistory.current = null;
    pendingShare.current = null;
    pendingTocAction.current = null;
    pendingCopySource.current = null;
    accountReturnRef.current = null;
    accountMenuHandoffRef.current = false;
    drawerSettingsHandoffRef.current = false;
    designFocusRef.current = false;
    landingConsumedWs.current = null;
    manualNavDone.current = false;
    clearHistoryUrl();
    setHistoryTarget(null);
    agentChat.reset();
    chatSessions.reset();
    sessionsLoadedKeyRef.current = "";
    setAgentTrigger(null);
    previousView.current = "doc";
    setClosedPages(new Set());
    contextEpoch.current++;
    invalidateVoiceSession();
    clearVoiceNavigationPending();
    clearEpoch.current++;
    pendingCollectionIds.current.clear();
    notesRefreshSeq.current++;
    setNotesRefreshBusy(false);
    setNotesRefreshError(null);
    setClearEpochNum((n) => n + 1);
    pendingToc.current = null;
    sectionJumpSeq.current += 1;
    setSectionJumpRequest(null);
    setSectionJumpTarget(null);
    setSectionBacklinksSuppressed(false);
    setMode("block");
    setSearchOpen(false);
    headingPrevRef.current = { key: "", outline: [] };
    setHeadingView(emptyHeadingViewState());
    state.current = { note: null, raw: "", dirty: false };
    setNote(null);
    setRawState("");
    setDirty(false);
    setConflict(false);
    setNotes([]);
    setGraph({ nodes: [], edges: [] });
    setBacklinks([]);
    setUnlinkedMentions([]);
    setSessionTabs(emptySessionTabs());
    setCollections([]);
    setCollectionsError(null);
    setCollectionCursor(null);
    selectionReplacementPending.current = false;
    setCollectionsLoading(false);
    setActiveCollection(null);
    setCollectionEntryView({});
    setCreateCollectionOpen(false);
    setTemplateManagerOpen(false);
    setTemplateManagerInitialId(null);
    setTemplateManagerReturnFocus(null);
    setSaveTemplateDialog(null);
    setTemplateTitlePrompt(null);
    setTemplateTitleBusy(false);
    setTemplateTitleError(null);
    setTemplateTitleAmbiguous(false);
    templateTitleAttempt.current = null;
    saveAsAbortRef.current?.abort();
    saveAsAbortRef.current = null;
    saveAsSeqRef.current += 1;
    templateApplyPending.current = null;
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
  async function loadCollections(cursor: typeof collectionCursor = null) {
    const wsId = workspaceIdRef.current;
    const epoch = clearEpoch.current;
    if (cursor && (!wsId || collectionsLoading || cursor.seq !== collectionListSeq.current)) return;
    const seq = cursor?.seq ?? ++collectionListSeq.current;
    const current = () =>
      seq === collectionListSeq.current &&
      epoch === clearEpoch.current &&
      wsId === workspaceIdRef.current;
    if (!cursor) selectionReplacementPending.current = true;
    setCollectionsLoading(true);
    try {
      const page = await collectionsClient.list({
        limit: 100,
        offset: cursor?.offset ?? 0,
        lang: currentLanguage(),
      });
      if (!current()) return;
      const items = Array.isArray(page.collections) ? page.collections : [];
      setCollections((list) => {
        const retained = cursor !== null ? list : [];
        const seen = new Set(retained.map((item) => item.id));
        return [...retained, ...items.filter((item) => !seen.has(item.id))];
      });
      setCollectionsError(null);
      setCollectionCursor(
        page.has_more && typeof page.next_offset === "number"
          ? { seq, offset: page.next_offset }
          : null,
      );
    } catch (err) {
      if (!current()) return;
      if (!cursor) {
        setCollectionCursor(null);
      }
      setCollectionsError(formatError(err));
    } finally {
      if (current()) {
        if (!cursor) selectionReplacementPending.current = false;
        setCollectionsLoading(false);
      }
    }
  }
  function notesRefreshCurrent(seq: number, wsId: string | null, epoch: number) {
    return (
      seq === notesRefreshSeq.current &&
      wsId === workspaceIdRef.current &&
      epoch === clearEpoch.current
    );
  }
  function isWorkspaceOriginCurrent(origin: { workspaceId: string; clearEpoch: number }) {
    return (
      origin.workspaceId === workspaceIdRef.current && origin.clearEpoch === clearEpoch.current
    );
  }
  async function refreshNotes(origin?: { workspaceId: string; clearEpoch: number }) {
    if (origin && !isWorkspaceOriginCurrent(origin)) return;
    setNotesRefreshBusy(true);
    await readNotes().catch(() => {});
  }
  const syncRefreshRef = useRef<() => void>(() => {});
  syncRefreshRef.current = () => {
    if (!workspaceIdRef.current) return;
    void refreshNotes().catch(() => {});
    void loadCollections();
    void reloadActiveCollection().catch(() => {});
  };
  useEffect(() => {
    if (!csrf) return;
    const unsubscribe = subscribeWorkspaceSync((msg) => {
      if (msg.workspaceId !== workspaceIdRef.current) return;
      syncRefreshRef.current();
    });
    const onOnline = () => syncRefreshRef.current();
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
      unsubscribe();
    };
  }, [csrf]);
  async function readNotes(safeError?: string) {
    const seq = ++notesRefreshSeq.current;
    notesRequestGenerationRef.current = seq;
    const wsId = workspaceIdRef.current;
    const epoch = clearEpoch.current;
    try {
      const list = await api("/notes");
      if (notesRefreshCurrent(seq, wsId, epoch)) {
        setNotes(list);
        setNotesAppliedGeneration(seq);
        setNotesRefreshError(null);
      }
      return list;
    } catch (error) {
      if (notesRefreshCurrent(seq, wsId, epoch))
        setNotesRefreshError(safeError ?? formatError(error));
      throw error;
    } finally {
      if (notesRefreshCurrent(seq, wsId, epoch)) setNotesRefreshBusy(false);
    }
  }
  async function refresh() {
    // Navigation must not discard the shared list; only a cleared context may.
    const epoch = clearEpoch.current;
    const requestedWsId = workspaceIdRef.current;
    const statusSeq = ++statusRefreshSeq.current;
    const [core, wsList, sharedList, pluginList] = await Promise.all([
      service.refresh(readNotes()),
      api("/workspaces").catch(() => [] as WorkspaceSummary[]),
      api("/shared-notes").catch(() => [] as SharedNoteSummary[]),
      api<InstalledPlugin[]>("/plugins/installed").catch(() => [] as InstalledPlugin[]),
      loadCollections(),
    ]);
    const { notes, status, policy, jev } = core;
    if (epoch !== clearEpoch.current) return;
    const active = wsList.find((w) => w.id === requestedWsId) ?? wsList[0];
    if (active && requestedWsId !== null && active.id !== requestedWsId) {
      // Membership fallback changed workspace: purge every collection surface and abort
      // in-flight collection work before refetching under the new workspace.
      workspaceIdRef.current = active.id;
      setWorkspaceId(active.id);
      setWorkspaceRole(active.role);
      setWorkspaces(wsList);
      setNotes([]);
      setSharedNotes([]);
      setCollections([]);
      setCollectionsError(null);
      setCollectionCursor(null);
      setCollectionsLoading(false);
      setActiveCollection(null);
      setCollectionEntryView({});
      setCreateCollectionOpen(false);
      setTemplateManagerOpen(false);
      setTemplateManagerInitialId(null);
      setTemplateManagerReturnFocus(null);
      setSaveTemplateDialog(null);
      setTemplateTitlePrompt(null);
      setTemplateTitleBusy(false);
      setTemplateTitleError(null);
      setTemplateTitleAmbiguous(false);
      templateTitleAttempt.current = null;
      saveAsAbortRef.current?.abort();
      saveAsAbortRef.current = null;
      saveAsSeqRef.current += 1;
      templateApplyPending.current = null;
      contextEpoch.current++;
      invalidateVoiceSession();
      clearVoiceNavigationPending();
      clearEpoch.current++;
      pendingCollectionIds.current.clear();
      notesRefreshSeq.current++;
      setNotesRefreshBusy(false);
      setNotesRefreshError(null);
      setClearEpochNum((n) => n + 1);
      setView((current) => (current === "collection" ? "doc" : current));
      setSessionTabs(emptySessionTabs());
      try {
        localStorage.setItem("graphstead-workspace", active.id);
      } catch {}
      await refresh();
      clearHistoryUrl(undefined, true);
      return;
    }
    if (statusSeq === statusRefreshSeq.current) setStatus(status);
    setPolicy(policy);
    setJev(jev);
    setWorkspaces(wsList);
    setSharedNotes(sharedList);
    setInstalledPlugins(pluginList);
    if (active) {
      if (workspaceIdRef.current !== active.id) {
        workspaceIdRef.current = active.id;
        setWorkspaceId(active.id);
        setSessionTabs(emptySessionTabs());
        try {
          localStorage.setItem("graphstead-workspace", active.id);
        } catch {}
      }
      setWorkspaceRole(active.role);
    }
    const allowedIds = new Set<string>([
      ...notes.map((item) => item.id),
      ...sharedList.map((item) => item.id),
    ]);
    setSessionTabs((prev) => pruneSessionTabs(prev, allowedIds));
  }
  async function searchAdoptionArtifacts() {
    if (!canEditWorkspace || adoptionConfirmInFlightRef.current) return;
    const seq = ++adoptionSearchSeq.current;
    const context = adoptionContextRef.current;
    setAdoptionSearchState("loading");
    setAdoptionSearchError("");
    const clearSelection = () => {
      setAdoptionArtifacts([]);
      setAdoptionArtifactId("");
      setAdoptionArtifactVersion("");
      clearAdoptionProposal();
    };
    try {
      const query = adoptionArtifactQuery.trim();
      const raw = await api<unknown>("/knowledge/artifacts?q=" + encodeURIComponent(query));
      if (seq !== adoptionSearchSeq.current || context !== adoptionContextRef.current) return;
      const artifacts = validateAdoptionArtifacts(raw);
      if (!artifacts) {
        setAdoptionSearchState("error");
        setAdoptionSearchError(t("adoption.pickerSearchError"));
        clearSelection();
        return;
      }
      setAdoptionArtifacts(artifacts);
      setAdoptionSearchState("ready");
      const selectedId = adoptionArtifactIdRef.current;
      const selectedVersion = adoptionArtifactVersionRef.current.trim();
      if (
        selectedId &&
        !artifacts.some(
          (artifact) => artifact.id === selectedId && String(artifact.version) === selectedVersion,
        )
      ) {
        setAdoptionArtifactId("");
        setAdoptionArtifactVersion("");
        clearAdoptionProposal();
      }
    } catch (error) {
      if (seq !== adoptionSearchSeq.current || context !== adoptionContextRef.current) return;
      const status =
        error && typeof error === "object" && "status" in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      if (status === 404) {
        setAdoptionSearchState("disabled");
        setAdoptionSearchError("");
        setAdoptionUnavailable(true);
        clearSelection();
      } else {
        setAdoptionSearchState("error");
        setAdoptionSearchError(t("adoption.pickerSearchError"));
        clearSelection();
      }
    }
  }
  async function loadAdoptionPreview() {
    const selectedArtifact = adoptionSelectedArtifact;
    const selectedTarget = adoptionTargetNote;
    const targetRevision = adoptionTargetRevision;
    if (
      adoptionConfirmInFlightRef.current ||
      !canEditWorkspace ||
      !selectedArtifact ||
      !selectedTarget ||
      targetRevision === null ||
      adoptionSearchState === "loading" ||
      (adoptionMode !== "append" && adoptionMode !== "replace_body")
    ) {
      return;
    }
    clearAdoptionProposal();
    const seq = ++adoptionPreviewSeq.current;
    const context = adoptionContextRef.current;
    const requestWorkspaceId = workspaceId;
    if (!requestWorkspaceId) return;
    const request: AdoptionPreviewRequest = {
      derived_artifact_id: selectedArtifact.id,
      derived_artifact_version: selectedArtifact.version,
      canonical_target_note_id: selectedTarget.id,
      expected_revision: targetRevision,
      mode: adoptionMode,
    };
    setAdoptionPreviewBusy(true);
    setAdoptionPreviewError("");
    try {
      const permissions = await api<unknown>(
        `/notes/${encodeURIComponent(selectedTarget.id)}/permissions`,
      ).catch(() => null);
      if (seq !== adoptionPreviewSeq.current || context !== adoptionContextRef.current) return;
      const access = validatePermissions(permissions, selectedTarget.id);
      if (!access?.read || !access.write) {
        setAdoptionPreviewError(t(access ? "adoption.previewForbidden" : "adoption.previewFailed"));
        return;
      }
      const raw = await api<unknown>("/knowledge/adoptions/preview", {
        method: "POST",
        body: request,
      });
      if (seq !== adoptionPreviewSeq.current || context !== adoptionContextRef.current) return;
      const candidate =
        raw && typeof raw === "object" && !Array.isArray(raw) && "proposal" in raw
          ? (raw as { proposal?: unknown }).proposal
          : null;
      const record =
        candidate && typeof candidate === "object" && !Array.isArray(candidate)
          ? (candidate as Record<string, unknown>)
          : null;
      if (
        !record ||
        record.workspace_id !== requestWorkspaceId ||
        record.derived_artifact_id !== request.derived_artifact_id ||
        record.derived_artifact_version !== request.derived_artifact_version ||
        record.canonical_target_note_id !== request.canonical_target_note_id ||
        record.mode !== request.mode ||
        record.expected_revision !== request.expected_revision ||
        record.expected_target_revision !== request.expected_revision
      ) {
        setAdoptionPreview(null);
        setAdoptionPreviewError(
          t(candidate ? "adoption.previewMismatch" : "adoption.invalidPolicy"),
        );
        return;
      }
      setAdoptionPreview({ proposal: candidate as AdoptionPreviewResponse["proposal"] });
    } catch (error) {
      if (seq !== adoptionPreviewSeq.current || context !== adoptionContextRef.current) return;
      setAdoptionPreview(null);
      const status =
        error && typeof error === "object" && "status" in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      if (status === 404) {
        setAdoptionUnavailable(true);
        setAdoptionPreviewError("");
      } else if (status === 400) {
        setAdoptionPreviewError(t("adoption.previewInvalid"));
      } else if (status === 403) {
        setAdoptionPreviewError(t("adoption.previewForbidden"));
      } else if (status === 409) {
        setAdoptionPreviewError(t("adoption.previewStale"));
      } else {
        setAdoptionPreviewError(t("adoption.previewFailed"));
      }
    } finally {
      if (seq === adoptionPreviewSeq.current && context === adoptionContextRef.current) {
        setAdoptionPreviewBusy(false);
      }
    }
  }
  async function refreshAfterAdoption(
    targetNoteId: string,
    committedRevision: number | null,
    historyApplicable: boolean,
  ): Promise<{ partialRefresh: boolean; reconcile: boolean }> {
    const context = adoptionContextRef.current;
    const contextEpochAtStart = contextEpoch.current;
    const activeBefore =
      state.current.note?.id === targetNoteId
        ? {
            title: state.current.note.title,
            raw: state.current.raw,
            dirty: state.current.dirty,
            conflict: conflictRef.current,
            composing: composingRef.current,
            saving: savingRef.current,
            rev: state.current.note.rev,
          }
        : null;
    const current = () =>
      context === adoptionContextRef.current && contextEpochAtStart === contextEpoch.current;
    const statusSeq = ++statusRefreshSeq.current;
    const results = await Promise.allSettled([
      readNotes(t("adoption.uncertainRefresh")),
      api<Status>("/status"),
      api<Note>("/notes/" + encodeURIComponent(targetNoteId)),
      historyApplicable
        ? api<unknown>(`/notes/${encodeURIComponent(targetNoteId)}/versions?limit=50`)
        : Promise.resolve(null),
    ]);
    if (!current()) return { partialRefresh: false, reconcile: false };
    let partialRefresh = false;
    let reconcile = false;
    const [notesResult, statusResult, noteResult, versionsResult] = results;
    if (notesResult.status === "rejected") partialRefresh = true;
    if (statusSeq === statusRefreshSeq.current) {
      if (statusResult.status === "fulfilled") setStatus(statusResult.value);
      else partialRefresh = true;
    }
    if (versionsResult.status === "rejected") {
      const status =
        versionsResult.reason &&
        typeof versionsResult.reason === "object" &&
        "status" in versionsResult.reason
          ? Number((versionsResult.reason as { status?: unknown }).status) || 0
          : 0;
      if (status !== 403) partialRefresh = true;
    }
    setHistoryTarget((currentHistory) =>
      currentHistory && currentHistory.noteId === targetNoteId ? null : currentHistory,
    );
    if (noteResult.status === "fulfilled" && noteResult.value?.id === targetNoteId) {
      const fresh = noteResult.value;
      if (activeBefore) {
        const activeNow = state.current;
        const flushedNow = window.wikiFlushBlock?.() ?? activeNow.raw;
        const localChanged =
          activeNow.note?.id !== targetNoteId ||
          activeNow.note.title !== activeBefore.title ||
          activeNow.note.rev !== activeBefore.rev ||
          activeNow.raw !== activeBefore.raw ||
          activeNow.dirty !== activeBefore.dirty ||
          flushedNow !== activeNow.raw ||
          activeNow.dirty ||
          conflictRef.current ||
          conflictRef.current !== activeBefore.conflict ||
          composingRef.current ||
          composingRef.current !== activeBefore.composing ||
          savingRef.current ||
          savingRef.current !== activeBefore.saving;
        const revisionMoved =
          committedRevision !== null
            ? fresh.rev !== committedRevision
            : fresh.rev < activeBefore.rev;
        if (localChanged || revisionMoved) {
          reconcile = true;
          if (activeNow.note && fresh.rev !== activeNow.note.rev) setConflict(true);
        } else {
          setNote((currentNote) =>
            currentNote && currentNote.id === fresh.id ? { ...currentNote, ...fresh } : currentNote,
          );
          setRawState(fresh.body);
          setDirty(false);
          setConflict(false);
          history.current = emptyHistory();
        }
      }
    } else {
      partialRefresh = true;
    }
    return { partialRefresh, reconcile };
  }
  async function refreshAfterMeetingAdoption(
    result: MeetingAdoptionCommitResult,
  ): Promise<
    "refreshed" | "reconcile" | "partial" | "loss-access" | "loss-missing" | "loss-expired"
  > {
    if (result.mode !== "append") return "refreshed";
    const wsId = workspaceIdRef.current;
    const epoch = contextEpoch.current;
    const targetId = result.note_id;
    const beforeNote = state.current.note;
    if (!targetId || !beforeNote || beforeNote.id !== targetId) return "refreshed";
    let flushed = state.current.raw;
    try {
      flushed = window.wikiFlushBlock?.() ?? state.current.raw;
    } catch {
      return "reconcile";
    }
    if (
      state.current.dirty ||
      conflictRef.current ||
      composingRef.current ||
      savingRef.current ||
      flushed !== state.current.raw
    ) {
      return "reconcile";
    }
    const snapshotRaw = state.current.raw;
    const snapshotTitle = beforeNote.title;
    const snapshotRev = beforeNote.rev;
    try {
      const fresh = await api<Note>(`/notes/${encodeURIComponent(targetId)}`);
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return "partial";
      const active = state.current;
      if (!active.note || active.note.id !== targetId) return "reconcile";
      let activeFlushed = active.raw;
      try {
        activeFlushed = window.wikiFlushBlock?.() ?? active.raw;
      } catch {
        activeFlushed = "\u0000";
      }
      const changedDuring =
        active.raw !== snapshotRaw ||
        active.dirty ||
        active.note.title !== snapshotTitle ||
        active.note.rev !== snapshotRev ||
        conflictRef.current ||
        composingRef.current ||
        savingRef.current ||
        activeFlushed !== active.raw;
      if (
        changedDuring ||
        fresh.id !== targetId ||
        fresh.rev !== result.revision ||
        fresh.title !== result.title
      ) {
        return "reconcile";
      }
      setNote((currentNote) =>
        currentNote && currentNote.id === fresh.id ? { ...currentNote, ...fresh } : currentNote,
      );
      setRawState(fresh.body);
      setDirty(false);
      setConflict(false);
      history.current = emptyHistory();
      setNotes((items) =>
        items.map((item) =>
          item.id === fresh.id
            ? {
                ...item,
                title: fresh.title,
                rev: fresh.rev,
                indexed: fresh.indexed,
                updated: fresh.updated,
              }
            : item,
        ),
      );
      return "refreshed";
    } catch (error) {
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return "partial";
      const status =
        error && typeof error === "object" && "status" in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      if (status === 403) return "loss-access";
      if (status === 404) return "loss-missing";
      if (status === 410) return "loss-expired";
      return "partial";
    }
  }
  async function confirmAdoption(request: AdoptionConfirmRequest) {
    if (adoptionConfirmInFlightRef.current) return;
    const selectedArtifact = adoptionSelectedArtifact;
    const selectedTarget = adoptionTargetNote;
    const targetRevision = adoptionTargetRevision;
    const proposal = adoptionPreview?.proposal ?? null;
    if (
      !selectedArtifact ||
      !selectedTarget ||
      targetRevision === null ||
      !proposal ||
      selectedArtifact.id !== request.derived_artifact_id ||
      selectedArtifact.version !== request.derived_artifact_version ||
      selectedTarget.id !== request.canonical_target_note_id ||
      targetRevision !== request.expected_revision ||
      adoptionMode !== request.mode ||
      proposal.derived_artifact_id !== request.derived_artifact_id ||
      proposal.derived_artifact_version !== request.derived_artifact_version ||
      proposal.canonical_target_note_id !== request.canonical_target_note_id ||
      proposal.expected_revision !== request.expected_revision ||
      proposal.mode !== request.mode ||
      proposal.confirmation_digest !== request.confirmation_digest ||
      proposal.audience_diff_digest !== request.audience_diff_digest ||
      proposal.declassification_required !== request.declassification_confirmed
    ) {
      setAdoptionConfirmOutcome({ kind: "error", code: "stale" });
      return;
    }
    const active = state.current;
    if (active.note?.id === selectedTarget.id) {
      const flushed = window.wikiFlushBlock?.() ?? active.raw;
      if (
        active.dirty ||
        conflictRef.current ||
        composingRef.current ||
        savingRef.current ||
        flushed !== active.raw
      ) {
        setAdoptionConfirmOutcome({ kind: "error", code: "local-draft" });
        return;
      }
    }
    const inFlightToken = {};
    adoptionConfirmInFlightRef.current = inFlightToken;
    // Discard any outstanding picker search before it can replace the reviewed selection.
    adoptionSearchSeq.current += 1;
    setAdoptionSearchState("ready");
    const generation = adoptionContextGenerationRef.current;
    const context = adoptionContextRef.current;
    const contextEpochAtStart = contextEpoch.current;
    const historyApplicable = workspaceRole === "owner";
    setAdoptionConfirmPending(true);
    setAdoptionConfirmOutcome(null);
    try {
      const raw = await api<unknown>("/knowledge/adoptions/confirm", {
        method: "POST",
        body: request,
      });
      if (
        generation !== adoptionContextGenerationRef.current ||
        context !== adoptionContextRef.current ||
        contextEpochAtStart !== contextEpoch.current
      ) {
        return;
      }
      const receiptKeys = [
        "status",
        "execution_status",
        "proposal_digest",
        "confirmation_digest",
        "audience_diff_digest",
        "declassification_required",
        "declassification_confirmed",
        "target_note_id",
        "derived_artifact_id",
        "derived_artifact_version",
        "mode",
        "expected_revision",
        "revision",
      ];
      const receipt =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      const receiptValid = Boolean(
        receipt &&
          Object.keys(receipt).sort().join("|") === receiptKeys.sort().join("|") &&
          receipt.status === "committed" &&
          receipt.execution_status === "committed" &&
          receipt.proposal_digest === proposal.proposal_digest &&
          receipt.confirmation_digest === request.confirmation_digest &&
          receipt.audience_diff_digest === request.audience_diff_digest &&
          receipt.declassification_required === proposal.declassification_required &&
          receipt.declassification_confirmed === request.declassification_confirmed &&
          receipt.target_note_id === request.canonical_target_note_id &&
          receipt.derived_artifact_id === request.derived_artifact_id &&
          receipt.derived_artifact_version === request.derived_artifact_version &&
          receipt.mode === request.mode &&
          receipt.expected_revision === request.expected_revision &&
          receipt.revision === request.expected_revision + 1,
      );
      const outcome: AdoptionConfirmOutcome = receiptValid
        ? { kind: "success" }
        : { kind: "uncertain", code: "receipt" };
      const committedRevision = receiptValid ? request.expected_revision + 1 : null;
      let refreshFlags = { partialRefresh: true, reconcile: false };
      try {
        refreshFlags = await refreshAfterAdoption(
          selectedTarget.id,
          committedRevision,
          historyApplicable,
        );
      } catch {
        refreshFlags = { partialRefresh: true, reconcile: false };
      }
      if (
        generation !== adoptionContextGenerationRef.current ||
        context !== adoptionContextRef.current ||
        contextEpochAtStart !== contextEpoch.current
      ) {
        return;
      }
      setAdoptionConfirmOutcome({ ...outcome, ...refreshFlags });
      notify(receiptValid ? t("adoption.confirmedStatus") : t("adoption.confirmUncertain"));
    } catch (error) {
      if (
        generation !== adoptionContextGenerationRef.current ||
        context !== adoptionContextRef.current ||
        contextEpochAtStart !== contextEpoch.current
      ) {
        return;
      }
      const status =
        error && typeof error === "object" && "status" in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      const errCode =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : error instanceof Error
            ? error.message
            : "";
      let code = "failed";
      if (status === 404 || errCode === "adoption_unavailable") code = "unavailable";
      else if (status === 403 || errCode === "write_denied") code = "forbidden";
      else if (
        status === 409 ||
        errCode === "precondition_stale" ||
        errCode === "confirmation_digest_mismatch" ||
        errCode === "human_confirmation_required"
      ) {
        code =
          errCode === "confirmation_digest_mismatch"
            ? "conflict"
            : errCode === "human_confirmation_required"
              ? "declassification"
              : "stale";
      } else if (status === 400 || errCode === "invalid_adoption_request") code = "invalid";
      if (code === "unavailable") setAdoptionUnavailable(true);
      setAdoptionConfirmOutcome({ kind: "error", code });
    } finally {
      if (adoptionConfirmInFlightRef.current === inFlightToken) {
        adoptionConfirmInFlightRef.current = null;
      }
      setAdoptionConfirmPending(false);
    }
  }
  async function switchWorkspace(nextId: string) {
    if (!nextId || nextId === workspaceIdRef.current) return false;
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm(t("dialogs.discardBeforeNavigate"))
    )
      return false;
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
    clearHistoryUrl(undefined, true);
    return true;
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
    clearHistoryUrl(undefined, true);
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
  const shareScope = useShareScope({
    api,
    authenticated: Boolean(csrf),
    sessionIdentity: user?.id ?? "",
    workspaceId,
    workspaceRole,
    noteId: note?.id ?? null,
    noteWorkspaceId: note?.workspace_id,
    refreshKey: shareRefreshKey,
  });
  function openShareModal(
    preferredScope: "note" | "workspace",
    preferredTab: "share" | "publish" = "share",
  ) {
    setShareDefaultScope(
      preferredScope === "note" && !state.current.note?.id ? "workspace" : preferredScope,
    );
    setShareInitialTab(preferredTab);
    setShareOpen(true);
  }
  function ensureSafeBeforeMutation(
    targetId: string | null,
    requireCleanForOther = false,
  ): boolean {
    if (composingRef.current || savingRef.current) {
      notify(t("pageActions.saveFirst"));
      return false;
    }
    const isCurrent = Boolean(targetId && state.current.note?.id === targetId);
    if (!isCurrent && !requireCleanForOther) return true;
    const previousRaw = state.current.raw;
    let flushed = previousRaw;
    try {
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    } catch {
      notify(t("pageActions.saveFirst"));
      return false;
    }
    if (state.current.dirty || conflictRef.current || flushed !== previousRaw) {
      notify(t("pageActions.saveFirst"));
      return false;
    }
    return true;
  }
  /** Single soft-delete path for the sidebar row menu and the page menu. */
  async function deletePage(target: { id: string | null; rev: number }) {
    if (!target.id || mutationInFlightRef.current) return;
    if (!ensureSafeBeforeMutation(target.id, false)) return;
    const epoch = contextEpoch.current;
    const wsId = workspaceIdRef.current;
    const roleAtStart = workspaceRole;
    if (!confirm(t("dialogs.confirmDelete"))) return;
    if (!ensureSafeBeforeMutation(target.id, false)) return;
    if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
    mutationInFlightRef.current = true;
    try {
      await api("/notes/" + target.id, { method: "DELETE", body: { rev: target.rev } });
    } catch (err) {
      const msg = errorMessage(err);
      if (epoch === contextEpoch.current && wsId === workspaceIdRef.current) {
        notify(
          msg === "collaboration_required"
            ? t("pageActions.collaborationBlocked")
            : msg || t("errors.requestFailed"),
        );
      }
      mutationInFlightRef.current = false;
      return;
    }
    try {
      if (epoch === contextEpoch.current && wsId === workspaceIdRef.current) {
        if (state.current.note?.id === target.id && !state.current.dirty) {
          setNote(null);
          setRawState("");
          setDirty(false);
        }
        await refresh();
        if (epoch === contextEpoch.current && wsId === workspaceIdRef.current) {
          if (roleAtStart === "owner")
            notify(t("trash.deletedOwnerToast"), {
              label: t("trash.open"),
              run: () => setTrashOpen(true),
            });
          else notify(t("trash.deletedEditorToast"));
        }
      }
    } finally {
      mutationInFlightRef.current = false;
    }
  }
  async function copyPageDeepLink(targetNoteId?: string | null) {
    const params = new URLSearchParams();
    if (workspaceIdRef.current) params.set("workspace", workspaceIdRef.current);
    if (targetNoteId) params.set("note", targetNoteId);
    const qs = params.toString();
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/${qs ? `?${qs}` : ""}`);
      notify(`${t("share.linkCopied")} · ${t("shareClarity.copyInternalHint")}`);
    } catch {
      notify(t("shareClarity.copyFailed"));
    }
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
  function coverMetaMessage(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    const key = coverErrorKey(code);
    if (key) return String(t(key as never));
    return formatError(error);
  }
  async function updateMeta(patch: { icon?: string; cover?: string }): Promise<CoverApplyResult> {
    const currentNote = state.current.note;
    if (!currentNote) return { ok: false, message: t("errors.requestFailed") };
    const previousIcon = currentNote.icon ?? "";
    const previousCover = currentNote.cover ?? "";
    const hasCoverPatch = patch.cover !== undefined;
    if (!currentNote.id) {
      setNote((current) => (current ? { ...current, ...patch } : current));
      setDirty(true);
      return { ok: true };
    }
    const nid = currentNote.id;
    const epoch = contextEpoch.current;
    const ws = workspaceIdRef.current;
    const body: Record<string, unknown> = { ...patch };
    if (hasCoverPatch) body.expected_cover = previousCover;
    if (draftNonceRef.current) body.draft_nonce = draftNonceRef.current;
    setNote((current) => (current && current.id === nid ? { ...current, ...patch } : current));
    try {
      const saved = await api<{ id: string; icon: string; cover: string }>(`/notes/${nid}/meta`, {
        method: "PUT",
        body,
      });
      if (
        epoch !== contextEpoch.current ||
        ws !== workspaceIdRef.current ||
        state.current.note?.id !== nid
      ) {
        return { ok: true };
      }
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
      if (draftNonceRef.current) clearDraftNonce();
      return { ok: true };
    } catch (error) {
      const message = coverMetaMessage(error);
      setNote((current) =>
        current && current.id === nid
          ? { ...current, icon: previousIcon, cover: previousCover }
          : current,
      );
      const status =
        error && typeof error === "object" && "status" in error
          ? Number((error as { status?: unknown }).status)
          : 0;
      const code = error instanceof Error ? error.message : "";
      if (status === 409 && code === "cover_changed") {
        try {
          const fresh = await api<Note>(`/notes/${nid}`);
          if (
            epoch === contextEpoch.current &&
            ws === workspaceIdRef.current &&
            state.current.note?.id === nid
          ) {
            setNote((current) =>
              current && current.id === nid
                ? { ...current, icon: fresh.icon, cover: fresh.cover }
                : current,
            );
            setNotes((list) =>
              list.map((item) =>
                item.id === fresh.id ? { ...item, icon: fresh.icon, cover: fresh.cover } : item,
              ),
            );
          }
        } catch {}
      }
      notify(message);
      return { ok: false, message };
    }
  }
  async function applyPageCover(cover: string): Promise<CoverApplyResult> {
    if (!state.current.note) return { ok: false, message: t("errors.requestFailed") };
    return updateMeta({ cover });
  }
  async function removePageCover(): Promise<CoverApplyResult> {
    if (!state.current.note) return { ok: false, message: t("errors.requestFailed") };
    return updateMeta({ cover: "" });
  }
  function openPageCoverPicker() {
    const current = state.current.note;
    if (!current) return;
    if (!current.id) ensureDraftNonce();
    setPageCoverPickerOpen(true);
  }
  async function duplicatePage(targetId: string) {
    if (mutationInFlightRef.current) return;
    if (!ensureSafeBeforeMutation(targetId, true)) return;
    const epoch = contextEpoch.current;
    const wsId = workspaceIdRef.current;
    mutationInFlightRef.current = true;
    try {
      const res = await api<{ id: string }>(`/notes/${targetId}/duplicate`, {
        method: "POST",
        body: { suffix: t("editor.conflictCopySuffix") },
      });
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
      await refresh();
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
      await openNote(res.id);
      if (wsId === workspaceIdRef.current) notify(t("notion.duplicatedToast"));
    } finally {
      mutationInFlightRef.current = false;
    }
  }
  const templateTr = (key: string, options?: Record<string, unknown>) =>
    String(t(key as never, options as never));
  function bumpTemplateRefresh() {
    setTemplateRefreshToken((value) => value + 1);
  }
  function openTemplateManager(templateId: string | null, returnFocus: HTMLElement | null) {
    if (!workspaceMember) return;
    setDrawer(false);
    setSheet(false);
    setTemplateManagerInitialId(templateId);
    setTemplateManagerReturnFocus(returnFocus);
    setTemplateManagerOpen(true);
  }
  function showAppliedTemplateOpenAction(noteId: string, wsId: string | null) {
    notify(templateTr("noteTemplates.appliedToastGeneric"), {
      label: templateTr("noteTemplates.openPage"),
      run: () => {
        void (async () => {
          if (!wsId || workspaceIdRef.current !== wsId) return;
          try {
            await refreshNotes();
            await loadCollections();
          } catch {}
          if (workspaceIdRef.current !== wsId) return;
          try {
            await openNote(noteId);
          } catch (e) {
            notify(formatError(e));
          }
        })();
      },
    });
  }
  async function finishAppliedTemplate(
    noteId: string,
    start: {
      wsId: string | null;
      epoch: number;
      raw: string;
      noteId: string | null;
      noteTitle: string | null;
    },
  ) {
    let refreshed = true;
    try {
      await refreshNotes();
      await loadCollections();
      await reloadActiveCollection();
    } catch {
      refreshed = false;
    }
    if (workspaceIdRef.current !== start.wsId) return;
    const editedDuring =
      state.current.raw !== start.raw ||
      (state.current.note?.id ?? null) !== start.noteId ||
      (state.current.note?.title ?? null) !== start.noteTitle ||
      conflictRef.current ||
      savingRef.current ||
      composingRef.current;
    const sameContext = contextEpoch.current === start.epoch;
    if (!refreshed || !sameContext || editedDuring) {
      showAppliedTemplateOpenAction(noteId, start.wsId);
      return;
    }
    setDirty(false);
    setConflict(false);
    state.current.dirty = false;
    conflictRef.current = false;
    try {
      const opened = await openNote(noteId);
      if (!opened) {
        showAppliedTemplateOpenAction(noteId, start.wsId);
        return;
      }
      if (workspaceIdRef.current === start.wsId) {
        notify(templateTr("noteTemplates.appliedToastGeneric"));
      }
    } catch (error) {
      if (workspaceIdRef.current === start.wsId) {
        notify(formatError(error), {
          label: templateTr("noteTemplates.retryOpen"),
          run: () => {
            void (async () => {
              if (!start.wsId || workspaceIdRef.current !== start.wsId) return;
              try {
                await openNote(noteId);
              } catch (e) {
                notify(formatError(e));
              }
            })();
          },
        });
      }
    }
  }
  async function applyTemplate(
    detail: NoteTemplateDetail,
    options: { title?: string; timezone?: string; requestId?: string; parentId?: string | null },
  ): Promise<{
    ok: boolean;
    cancelled?: boolean;
    error?: unknown;
    ambiguous?: boolean;
    requestId?: string;
  }> {
    if (!workspaceMember || !canEditWorkspace || !workspaceIdRef.current) {
      return { ok: false, error: new Error("template_forbidden") };
    }
    const previousRaw = state.current.raw;
    let flushed = previousRaw;
    try {
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    } catch {
      notify(templateTr("noteTemplates.saveFirst"));
      return { ok: false, cancelled: true };
    }
    if (
      state.current.dirty ||
      conflictRef.current ||
      savingRef.current ||
      composingRef.current ||
      flushed !== previousRaw
    ) {
      if (!confirm(t("dialogs.discardBeforeNew"))) return { ok: false, cancelled: true };
    }
    const wsId = workspaceIdRef.current;
    if (!wsId) return { ok: false, error: new Error("template_forbidden") };
    const epoch = contextEpoch.current;
    const start = {
      wsId,
      epoch,
      raw: state.current.raw,
      noteId: state.current.note?.id ?? null,
      noteTitle: state.current.note?.title ?? null,
    };
    const requestId = options.requestId ?? freshTemplateRequestId();
    const timezone = options.timezone || resolvedBrowserTimeZone();
    try {
      const receipt = await noteTemplatesClient.apply(detail.id, {
        expected_rev: detail.rev,
        request_id: requestId,
        parent_id: options.parentId ?? null,
        title: options.title ?? "",
        timezone,
      });
      await finishAppliedTemplate(receipt.note_id, start);
      return { ok: true, requestId };
    } catch (error) {
      return {
        ok: false,
        error,
        ambiguous: isAmbiguousTemplateError(error),
        requestId: templateErrorCode(error) === "template_request_reused" ? undefined : requestId,
      };
    }
  }
  async function runTemplateApply(
    detail: NoteTemplateDetail,
    options: { title: string; timezone: string; requestId: string; parentId: string | null },
    handleErrors: boolean,
  ) {
    const outcome = await applyTemplate(detail, options);
    if (outcome.ok) {
      templateApplyPending.current = null;
      return outcome;
    }
    if (outcome.cancelled) return outcome;
    if (!handleErrors) return outcome;
    const message = templateErrorText(outcome.error, templateTr);
    if (outcome.ambiguous) {
      templateApplyPending.current = {
        key: `${detail.id}:${detail.rev}:${options.timezone}:${options.title}`,
        requestId: options.requestId,
        detail,
        title: options.title,
        timezone: options.timezone,
        parentId: options.parentId,
      };
      notify(`${message} — ${templateTr("noteTemplates.ambiguousRetryHint")}`, {
        label: templateTr("noteTemplates.retryApply"),
        run: () => {
          const pending = templateApplyPending.current;
          if (!pending) return;
          void runTemplateApply(
            pending.detail,
            {
              title: pending.title,
              timezone: pending.timezone,
              requestId: pending.requestId,
              parentId: pending.parentId,
            },
            true,
          );
        },
      });
    } else {
      if (templateErrorCode(outcome.error) === "template_request_reused") {
        templateApplyPending.current = null;
      }
      notify(message);
    }
    return outcome;
  }
  async function quickApplyTemplate(detail: NoteTemplateDetail, options: { requestId: string }) {
    return runTemplateApply(
      detail,
      {
        title: "",
        timezone: resolvedBrowserTimeZone(),
        requestId: options.requestId,
        parentId: null,
      },
      true,
    );
  }
  function openTemplateTitlePrompt(detail: NoteTemplateDetail, returnFocus: HTMLElement | null) {
    if (!workspaceMember || !canEditWorkspace) return;
    templateTitleAttempt.current = null;
    setTemplateTitleBusy(false);
    setTemplateTitleError(null);
    setTemplateTitleAmbiguous(false);
    setTemplateTitlePrompt({ detail, returnFocus });
  }
  async function submitTemplateTitle(title: string, timezone: string) {
    const prompt = templateTitlePrompt;
    if (!prompt || templateTitleBusy) return;
    const key = `${prompt.detail.id}:${prompt.detail.rev}:${timezone}:${title}`;
    const previous = templateTitleAttempt.current;
    const requestId =
      previous && previous.key === key ? previous.requestId : freshTemplateRequestId();
    templateTitleAttempt.current = { key, requestId, title, timezone };
    setTemplateTitleBusy(true);
    setTemplateTitleError(null);
    setTemplateTitleAmbiguous(false);
    const outcome = await runTemplateApply(
      prompt.detail,
      { title, timezone, requestId, parentId: null },
      false,
    );
    if (outcome.ok) {
      if (templateTitleAttempt.current?.requestId === requestId) {
        templateTitleAttempt.current = null;
      }
      setTemplateTitleBusy(false);
      setTemplateTitlePrompt((current) =>
        current && current.detail.id === prompt.detail.id ? null : current,
      );
      setTemplateTitleError(null);
      setTemplateTitleAmbiguous(false);
      return;
    }
    if (outcome.cancelled) {
      setTemplateTitleBusy(false);
      return;
    }
    if (templateErrorCode(outcome.error) === "template_request_reused") {
      templateTitleAttempt.current = null;
    }
    setTemplateTitleBusy(false);
    setTemplateTitleError(templateErrorText(outcome.error, templateTr));
    setTemplateTitleAmbiguous(Boolean(outcome.ambiguous));
  }
  async function submitTemplateTitleAttempt(
    detail: NoteTemplateDetail,
    attempt: { key: string; requestId: string; title: string; timezone: string },
  ) {
    if (!templateTitlePrompt || templateTitleBusy) return;
    templateTitleAttempt.current = attempt;
    setTemplateTitleBusy(true);
    setTemplateTitleError(null);
    setTemplateTitleAmbiguous(false);
    const outcome = await runTemplateApply(
      detail,
      {
        title: attempt.title,
        timezone: attempt.timezone,
        requestId: attempt.requestId,
        parentId: null,
      },
      false,
    );
    if (outcome.ok) {
      if (templateTitleAttempt.current?.requestId === attempt.requestId) {
        templateTitleAttempt.current = null;
      }
      setTemplateTitleBusy(false);
      setTemplateTitlePrompt((current) =>
        current && current.detail.id === detail.id ? null : current,
      );
      setTemplateTitleError(null);
      setTemplateTitleAmbiguous(false);
      return;
    }
    if (outcome.cancelled) {
      setTemplateTitleBusy(false);
      return;
    }
    if (templateErrorCode(outcome.error) === "template_request_reused") {
      templateTitleAttempt.current = null;
    }
    setTemplateTitleBusy(false);
    setTemplateTitleError(templateErrorText(outcome.error, templateTr));
    setTemplateTitleAmbiguous(Boolean(outcome.ambiguous));
  }
  async function beginSaveAsTemplate(noteId: string) {
    if (!workspaceMember || !canEditWorkspace) return;
    if (mutationInFlightRef.current) return;
    if (!ensureSafeBeforeMutation(noteId, true)) return;
    const wsId = workspaceIdRef.current;
    if (!wsId) return;
    const epoch = contextEpoch.current;
    const seq = ++saveAsSeqRef.current;
    saveAsAbortRef.current?.abort();
    const ctrl = new AbortController();
    saveAsAbortRef.current = ctrl;
    const returnFocus =
      actionsReturnFocusRef.current ?? (document.activeElement as HTMLElement | null);
    try {
      const [sourceNote, props] = await Promise.all([
        api<Note>(`/notes/${encodeURIComponent(noteId)}`, { signal: ctrl.signal }),
        propertiesClient.getNote(noteId, ctrl.signal),
      ]);
      if (
        ctrl.signal.aborted ||
        seq !== saveAsSeqRef.current ||
        epoch !== contextEpoch.current ||
        wsId !== workspaceIdRef.current
      ) {
        return;
      }
      if (
        !sourceNote ||
        sourceNote.id !== noteId ||
        sourceNote.deleted ||
        !props ||
        props.note_id !== noteId
      ) {
        notify(templateTr("noteTemplates.sourceChanged"));
        return;
      }
      if (state.current.note?.id === noteId && state.current.note.rev !== sourceNote.rev) {
        notify(templateTr("noteTemplates.sourceChanged"));
        return;
      }
      const draft = noteToTemplateDraft(
        {
          id: sourceNote.id,
          title: sourceNote.title,
          body: sourceNote.body,
          icon: sourceNote.icon,
          cover: sourceNote.cover,
        },
        { properties: props.properties ?? {}, collections: props.collections ?? [] },
      );
      const seedCollections = new Map<string, string>();
      for (const item of props.collections ?? []) seedCollections.set(item.id, item.name);
      setSaveTemplateDialog({ draft, returnFocus, seedCollections });
    } catch (error) {
      if (ctrl.signal.aborted || seq !== saveAsSeqRef.current) return;
      notify(formatError(error));
    }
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
    setMode(value === "source" ? "source" : "block");
  }
  function changeContinuous(next: boolean) {
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    if (current !== state.current.raw) setRaw(current);
    if (!next) setHeadingView(emptyHeadingViewState());
    setContinuous(next);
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
    if (!jump.current || !note) return;
    const epoch = contextEpoch.current,
      id = note.id,
      anchor = jump.current;
    const target = citationTarget(headingOutline, raw, anchor);
    if (!target) {
      jump.current = null;
      return;
    }
    const revealChanged = revealHeadingTarget(target.lineStart, target.bodyStartOffset);
    let cancelled = false;
    let nestedFrame = 0;
    const run = () => {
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
        if (source.current) {
          source.current.focus();
          source.current.setSelectionRange(
            raw.slice(0, target.startOffset).replace(/\r\n?/g, "\n").length,
            raw.slice(0, target.endOffset).replace(/\r\n?/g, "\n").length,
          );
          jump.current = null;
        }
      } else if (scrollToHeadingInBlocks(raw, target.startOffset)) jump.current = null;
    };
    const retry = window.setTimeout(() => {
      if (jump.current === anchor) run();
    }, 160);
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      if (revealChanged && mode !== "source") {
        nestedFrame = requestAnimationFrame(() => {
          if (cancelled) return;
          nestedFrame = requestAnimationFrame(() => {
            if (!cancelled) run();
          });
        });
      } else run();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      if (nestedFrame) cancelAnimationFrame(nestedFrame);
    };
  }, [mode, note, raw]);
  useEffect(() => {
    const request = sectionJumpRequest;
    if (!request || !note || note.id !== request.noteId) return;
    const ctrl = new AbortController();
    let disposed = false;
    const copy = sectionLinksCopy(currentLanguage());
    void (async () => {
      try {
        const result = await api<HeadingAnchorResult>(
          `/notes/${encodeURIComponent(request.noteId)}/headings/${encodeURIComponent(request.anchorId)}`,
          { signal: ctrl.signal },
        );
        if (
          disposed ||
          ctrl.signal.aborted ||
          request.epoch !== contextEpoch.current ||
          state.current.note?.id !== request.noteId
        )
          return;
        if ("status" in result) {
          if (request.attempt !== sectionJumpSeq.current) return;
          notify(copy.pendingHeading, {
            label: copy.retry,
            run: () => {
              sectionJumpSeq.current += 1;
              setSectionJumpRequest({
                ...request,
                attempt: sectionJumpSeq.current,
              });
            },
          });
          return;
        }
        if (result.state !== "live") {
          notify(copy.retiredTarget);
          return;
        }
        if (state.current.note?.rev !== result.rev) {
          notify(copy.conflict);
          return;
        }
        setSectionJumpTarget({
          noteId: request.noteId,
          epoch: request.epoch,
          anchorId: result.anchor_id,
          start: result.start,
          end: result.end,
          sectionEnd: result.section_end,
          title: result.title,
        });
        setSectionJumpRequest(null);
      } catch (error) {
        if (disposed || ctrl.signal.aborted) return;
        const status =
          error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status)
            : 0;
        if (status === 401 || status === 403 || status === 404) {
          if (state.current.note?.id === request.noteId) {
            setSectionBacklinksSuppressed(true);
            setSectionJumpTarget(null);
            setSectionJumpRequest(null);
            if (status !== 401 && request.attempt === sectionJumpSeq.current) {
              notify(copy.unavailable);
            }
          } else if (request.attempt === sectionJumpSeq.current) {
            notify(copy.unavailable);
          }
          return;
        }
        if (status === 410) {
          notify(copy.retiredTarget);
          return;
        }
        if (request.attempt === sectionJumpSeq.current) notify(copy.unavailable);
      }
    })();
    return () => {
      disposed = true;
      ctrl.abort();
    };
  }, [api, sectionJumpRequest, note?.id, note?.rev]);
  useEffect(() => {
    const target = sectionJumpTarget;
    if (!target || !note) return;
    if (target.noteId !== note.id || target.epoch !== contextEpoch.current) {
      setSectionJumpTarget(null);
      return;
    }
    const startOffset = utf8ByteOffsetToStringOffset(raw, target.start);
    const endOffset = utf8ByteOffsetToStringOffset(raw, target.end);
    const entry =
      headingOutline.find((item) => item.startOffset === startOffset) ??
      headingOutline.find(
        (item) => startOffset >= item.startOffset && startOffset < item.bodyStartOffset,
      );
    const revealChanged = revealHeadingTarget(
      entry?.lineStart,
      entry?.bodyStartOffset ?? startOffset,
    );
    const epoch = contextEpoch.current;
    const id = note.id;
    let cancelled = false;
    let nestedFrame = 0;
    let retryTimer: number | undefined;
    let attempts = 0;
    const scheduleRetry = () => {
      if (cancelled || attempts >= 160) return;
      attempts += 1;
      clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => {
        if (!cancelled) run();
      }, 50);
    };
    const run = () => {
      if (cancelled) return;
      if (epoch !== contextEpoch.current || id !== state.current.note?.id) {
        setSectionJumpTarget(null);
        return;
      }
      if (document.querySelector('[role="dialog"][data-state="open"]')) {
        scheduleRetry();
        return;
      }
      if (mode === "source") {
        if (source.current) {
          const start = raw.slice(0, startOffset).replace(/\r\n?/g, "\n").length;
          const end = raw.slice(0, endOffset).replace(/\r\n?/g, "\n").length;
          source.current.focus();
          source.current.setSelectionRange(start, end);
          setSectionJumpTarget(null);
        } else {
          scheduleRetry();
        }
        return;
      }
      if (scrollToHeadingInBlocks(raw, startOffset)) {
        restoreRawOffset(startOffset, raw);
        setSectionJumpTarget(null);
      } else {
        scheduleRetry();
      }
    };
    const retry = window.setTimeout(() => {
      if (!cancelled) run();
    }, 160);
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      if (revealChanged && mode !== "source") {
        nestedFrame = requestAnimationFrame(() => {
          if (cancelled) return;
          nestedFrame = requestAnimationFrame(() => {
            if (!cancelled) run();
          });
        });
      } else run();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      clearTimeout(retryTimer);
      if (nestedFrame) cancelAnimationFrame(nestedFrame);
    };
  }, [mode, note, raw, sectionJumpTarget]);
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
      localStorage.setItem(EDITOR_SURFACE_STORAGE_KEY, continuous ? "unified" : "legacy-rows");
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
        const statusSeq = ++statusRefreshSeq.current;
        const [status] = await Promise.all([api("/status"), readNotes()]);
        if (epoch !== contextEpoch.current) return;
        const detail = id
          ? await Promise.all([
              api<Note>("/notes/" + id),
              api("/graph"),
              api<Backlink[]>("/backlinks/" + id),
              api<Annotations>("/notes/" + id + "/annotations"),
            ])
          : null;
        if (epoch !== contextEpoch.current) return;
        if (statusSeq === statusRefreshSeq.current) setStatus(status);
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
  ): Promise<boolean> {
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm(t("dialogs.discardBeforeNavigate"))
    )
      return false;
    const epoch = ++contextEpoch.current;
    beginVoiceNavigation(epoch);
    sectionJumpSeq.current += 1;
    setSectionJumpRequest(null);
    setSectionJumpTarget(null);
    setSectionBacklinksSuppressed(false);
    try {
      const [n, g, b, a] = await Promise.all([
        api<Note>("/notes/" + id),
        api("/graph"),
        api<Backlink[]>("/backlinks/" + id),
        api<Annotations>("/notes/" + id + "/annotations"),
      ]);
      if (epoch !== contextEpoch.current) return false;
      manualNavDone.current = true;
      clearHistoryUrl(n.id);
      setHistoryTarget(null);
      setPageCoverPickerOpen(false);
      clearDraftNonce();
      if (state.current.note?.id !== n.id) {
        headingPrevRef.current = { key: "", outline: [] };
        setHeadingView(emptyHeadingViewState());
      }
      setNote(n);
      setSessionTabs((prev) => openSessionTab(prev, n.id));
      const isLocalOpen = n.workspace_id
        ? n.workspace_id === workspaceIdRef.current
        : notes.some((summary) => summary.id === n.id);
      if (isLocalOpen) nav.visit(n.id);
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
        if (isCanonicalSectionUuid(anchor)) {
          jump.current = null;
          setSectionJumpRequest({
            noteId: n.id,
            anchorId: anchor,
            epoch,
            attempt: ++sectionJumpSeq.current,
          });
        } else jump.current = anchor;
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
      settleVoiceNavigation(epoch);
      return true;
    } catch (error) {
      if (epoch === contextEpoch.current) {
        if (losesContext(error, id, state.current.note?.id)) clearContext();
        else settleVoiceNavigation(epoch);
      }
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
    setSessionTabs((prev) => ({
      open: prev.open.filter((item) => item.id !== id),
      closed: prev.closed.filter((closedId) => closedId !== id),
    }));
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
    if (!canEditNoteRef.current) {
      notify(t("errors.requestFailed"));
      return;
    }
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
              workspace_id: saved.workspace_id ?? current.workspace_id,
              rev: saved.rev,
              indexed: saved.indexed,
              updated: saved.updated,
              body: saved.body,
            }
          : current,
      );
      if (!s.note.id && (s.note.icon || s.note.cover)) {
        const metaBody: Record<string, unknown> = {
          icon: s.note.icon,
          cover: s.note.cover,
          expected_cover: "",
        };
        const nonce = draftNonceRef.current;
        if (nonce) metaBody.draft_nonce = nonce;
        await api(`/notes/${saved.id}/meta`, {
          method: "PUT",
          body: metaBody,
        });
        if (nonce) clearDraftNonce();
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
    setPageCoverPickerOpen(false);
    clearDraftNonce();
    setPageCoverResolved(null);
    invalidateVoiceSession();
    clearVoiceNavigationPending();
    sectionJumpSeq.current += 1;
    setSectionJumpRequest(null);
    setSectionJumpTarget(null);
    setSectionBacklinksSuppressed(false);
    setNote({ id: null, parent_id: parentId, title, rev: 0, indexed: 0 });
    headingPrevRef.current = { key: "", outline: [] };
    setHeadingView(emptyHeadingViewState());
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
  const visibleNotes = useMemo(
    () => new Map(notes.map((summary) => [summary.id, summary])),
    [notes],
  );
  savingRef.current = saving;
  conflictRef.current = conflict;
  useEffect(() => {
    const start = () => {
      composingRef.current = true;
      setComposing(true);
    };
    const end = () => {
      composingRef.current = false;
      setComposing(false);
    };
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    return () => {
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposing(e) || composingRef.current) return;
      if (!csrf) return;
      if (historyTarget || actionsTarget) return;
      const mod = e.metaKey || e.ctrlKey;
      const targetEl = e.target as HTMLElement | null;
      const inEditable = Boolean(
        targetEl?.closest(
          'input,textarea,select,[contenteditable=""],[contenteditable="true"],[role="textbox"],.cm-editor,.ProseMirror',
        ),
      );
      if (templateManagerOpen || saveTemplateDialog || templateTitlePrompt) {
        const keyName = e.key.toLowerCase();
        if (
          mod &&
          (keyName === "s" ||
            keyName === "k" ||
            keyName === "p" ||
            keyName === "o" ||
            keyName === "g" ||
            keyName === "j")
        ) {
          e.preventDefault();
        }
        if (mod && keyName === "z" && !inEditable) e.preventDefault();
        return;
      }
      if (
        !mod &&
        e.altKey &&
        e.shiftKey &&
        !e.ctrlKey &&
        e.key.toLowerCase() === "f" &&
        !document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        const entry = headingCurrentEntryRef.current();
        if (entry) {
          e.preventDefault();
          headingEnterFocusRef.current(entry.id);
        }
        return;
      }
      if (
        !mod &&
        e.altKey &&
        e.shiftKey &&
        !e.ctrlKey &&
        e.key.toLowerCase() === "x" &&
        headingFocusRef.current &&
        !document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        e.preventDefault();
        headingExitFocusRef.current();
        return;
      }
      if (
        e.key === "Escape" &&
        headingFocusRef.current &&
        !inEditable &&
        !document.querySelector('[role="dialog"][data-state="open"]') &&
        !document.querySelector('.milkdown-slash-menu[data-show="true"]')
      ) {
        e.preventDefault();
        headingExitFocusRef.current();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        const isDesktopMac =
          /Mac/i.test(navigator.platform || "") &&
          !/iPhone|iPad|iPod/i.test(navigator.userAgent || "");
        if (
          e.cancelable &&
          isDesktopMac &&
          e.metaKey &&
          !e.ctrlKey &&
          !inEditable &&
          !savingRef.current &&
          !searchOpen &&
          !settingsOpen &&
          !shareOpen &&
          !trashOpen &&
          !paletteOpen &&
          !moveTarget &&
          !marketplaceOpen &&
          !createCollectionOpen &&
          !wikiLinkOpen &&
          !e.repeat &&
          note?.id &&
          workspaceRole === "owner"
        ) {
          const summary = visibleNotes.get(note.id);
          const wsId = workspaceIdRef.current;
          const epoch = contextEpoch.current;
          const noteId = note.id;
          const explicitForeign = Boolean(note.workspace_id && wsId && note.workspace_id !== wsId);
          if (summary && wsId && !explicitForeign) {
            e.preventDefault();
            void api<unknown>(`/notes/${encodeURIComponent(noteId)}/permissions`, {
              headers: { "X-Workspace-Id": wsId },
            })
              .then((rawPerm) => {
                if (
                  epoch !== contextEpoch.current ||
                  wsId !== workspaceIdRef.current ||
                  state.current.note?.id !== noteId
                ) {
                  return;
                }
                const valid = validatePermissions(rawPerm, noteId);
                if (valid && valid.admin && valid.write) {
                  setMoveShortcutSupported(true);
                  setMoveTarget(summary);
                }
              })
              .catch(() => {});
          }
        }
        return;
      }
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openCommandSearch();
      }
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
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
        if (view === "collection" || targetEl?.closest(".col-shell")) return;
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
  }, [
    csrf,
    note,
    raw,
    dirty,
    searchOpen,
    policy,
    annotations,
    contextTab,
    view,
    compactSettings,
    historyTarget,
    actionsTarget,
    settingsOpen,
    shareOpen,
    trashOpen,
    paletteOpen,
    moveTarget,
    marketplaceOpen,
    createCollectionOpen,
    wikiLinkOpen,
    workspaceRole,
    visibleNotes,
    templateManagerOpen,
    saveTemplateDialog,
    templateTitlePrompt,
  ]);
  function clearHistoryUrl(noteId?: string, clearWorkspaceLink = false) {
    const params = new URLSearchParams(location.search);
    const hadHistory = params.has("history") || params.has("version");
    const wsId = workspaceIdRef.current;
    const nextNote =
      noteId &&
      (params.get("note") !== noteId || (wsId !== null && params.get("workspace") !== wsId));
    const workspaceLinkKeys = ["workspace", "note", "title", "anchor", "rev", "history", "version"];
    const hadWorkspaceLink = clearWorkspaceLink && workspaceLinkKeys.some((key) => params.has(key));
    if (!hadHistory && !nextNote && !hadWorkspaceLink) return;
    if (clearWorkspaceLink) {
      for (const key of workspaceLinkKeys) params.delete(key);
    } else {
      if (hadHistory) {
        params.delete("history");
        params.delete("version");
      }
      if (noteId) {
        params.delete("title");
        if (wsId) params.set("workspace", wsId);
        params.set("note", noteId);
      }
    }
    const qs = params.toString();
    window.history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
  }
  function closeVersionHistory() {
    pendingHistory.current = null;
    setHistoryTarget(null);
    clearHistoryUrl();
  }
  function historyGuardMessage(target?: VersionSnapshot | null): string | null {
    if (composingRef.current) return t("history.dirtyGuard");
    const active = state.current.note;
    const wsId = workspaceIdRef.current;
    if (!active?.id || !wsId || workspaceRole !== "owner") return t("history.ownerOnly");
    if (active.workspace_id && active.workspace_id !== wsId) return t("history.ownerOnly");
    if (target) {
      if (
        target.workspaceId !== wsId ||
        target.noteId !== active.id ||
        target.rev !== active.rev ||
        target.epoch !== contextEpoch.current
      ) {
        return t("history.errorStale");
      }
    }
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (state.current.dirty || flushed !== previousRaw || conflict) {
      return t("history.dirtyGuard");
    }
    return null;
  }
  async function openVersionHistory(
    targetNote?: EditorDocument | null,
    initialVersion?: number | null,
  ) {
    const active = targetNote ?? state.current.note;
    const wsId = workspaceIdRef.current;
    const epoch = contextEpoch.current;
    if (!active?.id || !wsId) return;
    if (workspaceRole !== "owner") {
      notify(t("history.ownerOnly"));
      return;
    }
    if (composingRef.current) {
      notify(t("history.dirtyGuard"));
      return;
    }
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (state.current.dirty || flushed !== previousRaw || conflict) {
      notify(t("history.dirtyGuard"));
      return;
    }
    if (active.workspace_id && active.workspace_id !== wsId) {
      notify(t("history.ownerOnly"));
      return;
    }
    if (!active.workspace_id) {
      try {
        const perm = await api<NotePermissions>(
          `/notes/${encodeURIComponent(active.id)}/permissions`,
        );
        if (
          epoch !== contextEpoch.current ||
          workspaceIdRef.current !== wsId ||
          state.current.note?.id !== active.id ||
          state.current.note?.rev !== active.rev
        ) {
          return;
        }
        if (!perm.admin) {
          notify(t("history.ownerOnly"));
          return;
        }
      } catch {
        if (epoch === contextEpoch.current) notify(t("history.ownerOnly"));
        return;
      }
    }
    setHistoryTarget({
      workspaceId: wsId,
      noteId: active.id,
      rev: active.rev,
      title: active.title,
      body: flushed,
      epoch,
      initialVersion: initialVersion ?? null,
    });
  }
  useEffect(() => {
    const pending = pendingHistory.current;
    if (!pending) return;
    if (pending.epoch !== contextEpoch.current || pending.workspaceId !== workspaceId) {
      pendingHistory.current = null;
      clearHistoryUrl();
      return;
    }
    if (!note?.id || note.id !== pending.noteId) return;
    pendingHistory.current = null;
    if (workspaceRole !== "owner") {
      clearHistoryUrl();
      notify(t("history.ownerOnly"));
      return;
    }
    void safe(() => openVersionHistory(note, pending.version))();
  }, [note, workspaceId, workspaceRole, raw]);
  useEffect(() => {
    const pending = pendingShare.current;
    if (!pending) return;
    if (pending.epoch !== contextEpoch.current || pending.workspaceId !== workspaceId) {
      pendingShare.current = null;
      return;
    }
    if (!note?.id || note.id !== pending.noteId) return;
    pendingShare.current = null;
    openShareModal("note", "share");
  }, [note, workspaceId]);
  useEffect(() => {
    const pending = pendingTocAction.current;
    if (!pending) return;
    if (pending.epoch !== contextEpoch.current || pending.workspaceId !== workspaceId) {
      pendingTocAction.current = null;
      return;
    }
    if (!note?.id || note.id !== pending.noteId) return;
    pendingTocAction.current = null;
    setView("doc");
    setFocusMode(false);
    setContextTab("toc");
    if (matchMedia("(max-width:699px)").matches) setSheet(true);
    else setContextClosed(false);
  }, [note, workspaceId]);
  useEffect(() => {
    const pending = pendingCopySource.current;
    if (!pending) return;
    if (pending.epoch !== contextEpoch.current || pending.workspaceId !== workspaceId) {
      pendingCopySource.current = null;
      return;
    }
    if (!note?.id || note.id !== pending.noteId) return;
    pendingCopySource.current = null;
    openPageActions("header", note, null, "page.copySource");
  }, [note, workspaceId]);
  const actionsKey =
    actionsTarget && actionsTarget.targetKind === "saved" && actionsTarget.noteId
      ? `${actionsTarget.epoch}:${actionsTarget.workspaceId ?? ""}:${actionsTarget.noteId}:${actionsTarget.serial}:${actionsPermTick}`
      : "";
  useEffect(() => {
    actionsAbort.current?.abort();
    if (!actionsTarget || actionsTarget.targetKind !== "saved" || !actionsTarget.noteId) {
      setActionsPerms({ key: "", state: "idle", perms: null });
      return;
    }
    const ctrl = new AbortController();
    actionsAbort.current = ctrl;
    const reqKey = actionsKey;
    const nid = actionsTarget.noteId;
    const wsId = actionsTarget.workspaceId;
    setActionsPerms({ key: reqKey, state: "loading", perms: null });
    const run = async () => {
      try {
        const rawPerm = await api<unknown>(`/notes/${encodeURIComponent(nid)}/permissions`, {
          signal: ctrl.signal,
          headers: wsId ? { "X-Workspace-Id": wsId } : undefined,
        });
        if (ctrl.signal.aborted) return;
        const valid = validatePermissions(rawPerm, nid);
        if (!valid || !valid.read) {
          setActionsPerms({ key: reqKey, state: "error", perms: null });
          return;
        }
        setActionsPerms({ key: reqKey, state: "ready", perms: valid });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (accessFailure(err)) {
          setActionsTarget(null);
          clearContext();
          return;
        }
        setActionsPerms({ key: reqKey, state: "error", perms: null });
      }
    };
    void run();
    return () => {
      ctrl.abort();
    };
  }, [actionsKey, actionsTarget, api]);
  const palettePermKey =
    paletteOpen && note?.id && workspaceId
      ? `${user?.id ?? ""}:${workspaceId}:${workspaceRole ?? "none"}:${note.id}:${note.rev}`
      : "";
  useEffect(() => {
    paletteAbort.current?.abort();
    if (!paletteOpen || !note?.id || !workspaceId) {
      setPalettePerms({ key: "", state: "idle", perms: null });
      return;
    }
    const ctrl = new AbortController();
    paletteAbort.current = ctrl;
    const reqKey = palettePermKey;
    const nid = note.id;
    const wsId = workspaceId;
    setPalettePerms({ key: reqKey, state: "loading", perms: null });
    void api<unknown>(`/notes/${encodeURIComponent(nid)}/permissions`, {
      signal: ctrl.signal,
      headers: { "X-Workspace-Id": wsId },
    })
      .then((rawPerm) => {
        if (ctrl.signal.aborted) return;
        const valid = validatePermissions(rawPerm, nid);
        if (!valid || !valid.read) {
          setPalettePerms({ key: reqKey, state: "error", perms: null });
          return;
        }
        setPalettePerms({ key: reqKey, state: "ready", perms: valid });
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (accessFailure(err)) {
          setPaletteOpen(false);
          clearContext();
          return;
        }
        setPalettePerms({ key: reqKey, state: "error", perms: null });
      });
    return () => ctrl.abort();
  }, [paletteOpen, palettePermKey, note?.id, note?.rev, workspaceId, api]);
  const settingsNotePermKey =
    settingsOpen && note?.id && workspaceId
      ? `${user?.id ?? ""}:${workspaceId}:${workspaceRole ?? "none"}:${note.id}:${note.rev}`
      : "";
  useEffect(() => {
    settingsNoteAbort.current?.abort();
    if (!settingsOpen || !note?.id || !workspaceId) {
      setSettingsNotePerms({ key: "", state: "idle", perms: null });
      return;
    }
    const ctrl = new AbortController();
    settingsNoteAbort.current = ctrl;
    const reqKey = settingsNotePermKey;
    const nid = note.id;
    const wsId = workspaceId;
    setSettingsNotePerms({ key: reqKey, state: "loading", perms: null });
    void api<unknown>(`/notes/${encodeURIComponent(nid)}/permissions`, {
      signal: ctrl.signal,
      headers: { "X-Workspace-Id": wsId },
    })
      .then((rawPerm) => {
        if (ctrl.signal.aborted) return;
        const valid = validatePermissions(rawPerm, nid);
        if (!valid || !valid.read) {
          setSettingsNotePerms({ key: reqKey, state: "error", perms: null });
          return;
        }
        setSettingsNotePerms({ key: reqKey, state: "ready", perms: valid });
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        setSettingsNotePerms({ key: reqKey, state: "error", perms: null });
      });
    return () => ctrl.abort();
  }, [settingsOpen, settingsNotePermKey, note?.id, note?.rev, workspaceId, api]);
  function openPageActions(
    surface: PageActionSurface,
    target: EditorDocument | NoteSummary | null,
    triggerEl?: HTMLElement | null,
    initialFocusId: PageActionId | null = null,
  ) {
    if (triggerEl) actionsReturnFocusRef.current = triggerEl;
    const wsId = workspaceIdRef.current;
    const sessionId = user?.id ?? "";
    const epoch = contextEpoch.current;
    const serial = ++actionsSerial.current;
    if (!target) {
      setActionsTarget({
        surface,
        targetKind: "none",
        noteId: null,
        rev: 0,
        title: "",
        updated: null,
        sessionId,
        workspaceId: wsId,
        workspaceRole,
        epoch,
        serial,
        localWorkspace: true,
        hasVisibleSummary: false,
        initialFocusId,
      });
      return;
    }
    if (!target.id) {
      setActionsTarget({
        surface,
        targetKind: "draft",
        noteId: null,
        rev: 0,
        title: target.title || t("editor.untitledPlaceholder"),
        updated: null,
        sessionId,
        workspaceId: wsId,
        workspaceRole,
        epoch,
        serial,
        localWorkspace: true,
        hasVisibleSummary: false,
        initialFocusId,
      });
      return;
    }
    const summary = visibleNotes.get(target.id);
    const noteWsId = target.workspace_id ?? summary?.workspace_id;
    const localWorkspace = target.workspace_id
      ? target.workspace_id === wsId
      : noteWsId
        ? noteWsId === wsId
        : Boolean(summary);
    setActionsTarget({
      surface,
      targetKind: "saved",
      noteId: target.id,
      rev: target.rev,
      title: target.title,
      updated: target.updated ?? (summary && summary.rev === target.rev ? summary.updated : null),
      sessionId,
      workspaceId: wsId,
      workspaceRole,
      noteWorkspaceId: noteWsId,
      epoch,
      serial,
      localWorkspace,
      hasVisibleSummary: Boolean(summary),
      initialFocusId,
    });
  }
  async function copyMarkdownSourceNow() {
    if (composingRef.current) {
      notify(t("pageActions.copyFailed"));
      return;
    }
    try {
      const source = window.wikiFlushBlock?.() ?? state.current.raw;
      await navigator.clipboard.writeText(source);
      notify(t("pageActions.copySuccess"));
    } catch {
      notify(t("pageActions.copyFailed"));
    }
  }
  function buildActionContext(
    target: {
      targetKind: PageActionTargetKind;
      noteId: string | null;
      localWorkspace: boolean;
      hasVisibleSummary: boolean;
    },
    permState: "idle" | "loading" | "ready" | "error",
    perms: NotePermissions | null,
  ): PageActionContext {
    const isCurrent = Boolean(target.noteId && note?.id === target.noteId);
    const canRead =
      target.targetKind === "draft" ? true : permState === "ready" ? Boolean(perms?.read) : true;
    const isPinned = Boolean(target.noteId && pinned.has(target.noteId));
    const atPinCap = !isPinned && nav.prefs.pinned_note_ids.length >= MAX_PINNED_NOTES;
    return {
      targetKind: target.targetKind,
      isCurrent,
      localWorkspace: target.localWorkspace,
      workspaceRole,
      hasVisibleSummary: target.hasVisibleSummary,
      pinned: isPinned,
      favoriteDisabled: nav.status !== "ready" || atPinCap,
      dirty,
      conflict,
      saving,
      permissionsState: target.targetKind === "saved" ? permState : "ready",
      canRead,
      canWrite: permState === "ready" ? Boolean(perms?.write) : false,
      canAdmin: permState === "ready" ? Boolean(perms?.admin) : false,
    };
  }
  function dispatchPageAction(
    id: PageActionId,
    target: {
      targetKind: PageActionTargetKind;
      noteId: string | null;
      rev: number;
      title: string;
      epoch?: number;
      workspaceId?: string | null;
      sessionId?: string;
    },
  ) {
    if (
      (target.epoch !== undefined && target.epoch !== contextEpoch.current) ||
      (target.workspaceId !== undefined && target.workspaceId !== workspaceIdRef.current) ||
      (target.sessionId !== undefined && target.sessionId !== (user?.id ?? ""))
    ) {
      setActionsTarget(null);
      return;
    }
    switch (id) {
      case "page.open":
        if (target.noteId) {
          setActionsTarget(null);
          if (!savingRef.current && note?.id !== target.noteId)
            void safe(() => openNote(target.noteId!))();
        }
        break;
      case "page.copyLink":
        if (target.noteId) {
          setActionsTarget(null);
          void copyPageDeepLink(target.noteId);
        }
        break;
      case "page.copySource":
        if (target.targetKind === "draft" || (target.noteId && note?.id === target.noteId)) {
          setActionsTarget(null);
          void copyMarkdownSourceNow();
        } else if (target.noteId && !savingRef.current) {
          setActionsTarget(null);
          setDrawer(false);
          const intent = workspaceIdRef.current
            ? {
                workspaceId: workspaceIdRef.current,
                noteId: target.noteId,
                epoch: contextEpoch.current + 1,
              }
            : null;
          if (intent) pendingCopySource.current = intent;
          void safe(async () => {
            const opened = await openNote(target.noteId!);
            if (!opened && pendingCopySource.current === intent) pendingCopySource.current = null;
          })();
        }
        break;
      case "page.pin":
        if (target.noteId) {
          setActionsTarget(null);
          togglePin(target.noteId);
        }
        break;
      case "page.subpage":
        if (target.noteId) {
          setActionsTarget(null);
          setDrawer(false);
          createSubpage(target.noteId);
        }
        break;
      case "page.duplicate":
        if (target.noteId) {
          setActionsTarget(null);
          void safe(() => duplicatePage(target.noteId!))();
        }
        break;
      case "page.saveAsTemplate":
        if (target.noteId) {
          setActionsTarget(null);
          setDrawer(false);
          void safe(() => beginSaveAsTemplate(target.noteId!))();
        }
        break;
      case "page.move":
        if (target.noteId) {
          const summary = visibleNotes.get(target.noteId);
          setActionsTarget(null);
          setDrawer(false);
          if (summary) setMoveTarget(summary);
        }
        break;
      case "page.toc":
        setActionsTarget(null);
        setDrawer(false);
        if (target.targetKind === "draft" || (target.noteId && note?.id === target.noteId)) {
          setView("doc");
          setFocusMode(false);
          setContextTab("toc");
          if (matchMedia("(max-width:699px)").matches) setSheet(true);
          else setContextClosed(false);
        } else if (target.noteId && !savingRef.current) {
          const intent = workspaceIdRef.current
            ? {
                workspaceId: workspaceIdRef.current,
                noteId: target.noteId,
                epoch: contextEpoch.current + 1,
              }
            : null;
          if (intent) pendingTocAction.current = intent;
          void safe(async () => {
            const opened = await openNote(target.noteId!);
            if (!opened && pendingTocAction.current === intent) pendingTocAction.current = null;
          })();
        }
        break;
      case "core.versionHistory":
        setActionsTarget(null);
        setDrawer(false);
        if (target.noteId) {
          if (note?.id === target.noteId) {
            void safe(() => openVersionHistory(note))();
          } else if (!savingRef.current) {
            const intent = workspaceIdRef.current
              ? {
                  workspaceId: workspaceIdRef.current,
                  noteId: target.noteId,
                  version: null,
                  epoch: contextEpoch.current + 1,
                }
              : null;
            if (intent) pendingHistory.current = intent;
            void safe(async () => {
              const opened = await openNote(target.noteId!);
              if (!opened && pendingHistory.current === intent) pendingHistory.current = null;
            })();
          }
        }
        break;
      case "core.share":
        setActionsTarget(null);
        setDrawer(false);
        if (!target.noteId) {
          openShareModal("workspace", "share");
        } else if (note?.id === target.noteId) {
          openShareModal("note", "share");
        } else if (!savingRef.current) {
          const intent = workspaceIdRef.current
            ? {
                workspaceId: workspaceIdRef.current,
                noteId: target.noteId,
                epoch: contextEpoch.current + 1,
              }
            : null;
          if (intent) pendingShare.current = intent;
          void safe(async () => {
            const opened = await openNote(target.noteId!);
            if (!opened && pendingShare.current === intent) pendingShare.current = null;
          })();
        }
        break;
      case "core.trash":
        setActionsTarget(null);
        setDrawer(false);
        setTrashOpen(true);
        break;
      case "page.delete":
        if (target.noteId) {
          setActionsTarget(null);
          void safe(() => deletePage({ id: target.noteId, rev: target.rev }))();
        }
        break;
    }
  }
  useEffect(() => {
    if (!csrf || deepHandled.current || activeShareToken) return;
    const params = new URLSearchParams(location.search);
    const paramWs = params.get("workspace");
    const id = params.get("note");
    const title = params.get("title");
    const wantHistory = params.get("history") === "1";
    const rawVer = params.get("version");
    const parsedVer =
      rawVer && /^[1-9][0-9]*$/.test(rawVer) && Number.isSafeInteger(Number(rawVer))
        ? Number(rawVer)
        : null;
    const paramView = params.get("view");
    deepHandled.current = true;
    if (wantHistory || id || title) manualNavDone.current = true;
    const run = async () => {
      if (paramWs && paramWs !== workspaceIdRef.current) {
        workspaceIdRef.current = paramWs;
        setWorkspaceId(paramWs);
        await refresh();
      }
      if (id) {
        if (wantHistory && workspaceIdRef.current) {
          pendingHistory.current = {
            workspaceId: workspaceIdRef.current,
            noteId: id,
            version: parsedVer,
            epoch: contextEpoch.current + 1,
          };
        }
        const opened = await openNote(id, {
          anchor: params.get("anchor"),
          revision: Number(params.get("rev")) || undefined,
        });
        if (!opened && wantHistory) {
          pendingHistory.current = null;
          clearHistoryUrl();
        }
      } else if (title) {
        await resolveLink(title, params.get("anchor"));
      } else if (paramView === "design") {
        setView("design");
      }
    };
    if (paramWs || id || title || paramView === "design") safe(run)();
  }, [csrf, activeShareToken]);
  useEffect(() => {
    if (!csrf || !workspaceId || activeShareToken || pendingInviteToken) return;
    if (nav.status !== "ready" || landingConsumedWs.current === workspaceId) return;
    if (manualNavDone.current || state.current.note || state.current.dirty || view !== "doc") {
      landingConsumedWs.current = workspaceId;
      return;
    }
    const landingId = nav.prefs.landing_note_id;
    if (!landingId) {
      landingConsumedWs.current = workspaceId;
      return;
    }
    if (!visibleNotes.has(landingId)) {
      if (notes.length > 0) {
        landingConsumedWs.current = workspaceId;
      }
      return;
    }
    landingConsumedWs.current = workspaceId;
    void safe(() => openNote(landingId))();
  }, [
    csrf,
    workspaceId,
    activeShareToken,
    pendingInviteToken,
    nav.status,
    nav.prefs.landing_note_id,
    visibleNotes,
    notes.length,
    view,
  ]);
  useEffect(() => {
    setPendingSettingJump(null);
    accountReturnRef.current = null;
    accountMenuHandoffRef.current = false;
    drawerSettingsHandoffRef.current = false;
    designFocusRef.current = false;
  }, [workspaceId, user?.id]);
  useEffect(() => {
    if (!settingsOpen || !pendingSettingJump) return;
    if (settingsTab !== pendingSettingJump.tab) return;
    const targetId = pendingSettingJump.id;
    const serial = pendingSettingJump.serial;
    const deadline = Date.now() + 1000;
    let cancelled = false;
    let rafId = 0;
    const isDisabledEl = (el: HTMLElement) =>
      ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) ||
      el.getAttribute("aria-disabled") === "true";
    const focusEl = (el: HTMLElement) => {
      el.scrollIntoView({ block: "nearest" });
      if (!isDisabledEl(el)) {
        el.focus({ preventScroll: true });
        return;
      }
      const row = el.closest<HTMLElement>(
        ".agent-management, .set, .settings-section, .settings-detail",
      );
      const desc = row?.querySelector<HTMLElement>("p.share-desc, [role='status'], [role='alert']");
      if (desc) {
        if (!desc.hasAttribute("tabindex")) desc.setAttribute("tabindex", "-1");
        desc.focus({ preventScroll: true });
      }
    };
    const tryFocus = () => {
      if (cancelled) return;
      const container = document.querySelector(".settings-detail");
      const exact =
        container?.querySelector<HTMLElement>(`[data-setting-id="${targetId}"]`) ?? null;
      if (exact) {
        if (!isDisabledEl(exact)) {
          focusEl(exact);
          setPendingSettingJump((cur) => (cur?.serial === serial ? null : cur));
          return;
        }
        if (targetId.startsWith("agent.") && Date.now() < deadline) {
          rafId = requestAnimationFrame(tryFocus);
          return;
        }
        focusEl(exact);
        setPendingSettingJump((cur) => (cur?.serial === serial ? null : cur));
        return;
      }
      if (Date.now() < deadline) {
        rafId = requestAnimationFrame(tryFocus);
        return;
      }
      setPendingSettingJump((cur) => (cur?.serial === serial ? null : cur));
    };
    rafId = requestAnimationFrame(tryFocus);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [settingsOpen, settingsTab, pendingSettingJump, peopleSubTabReq, workspaceId, user?.id]);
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
  const workspaceMember = Boolean(workspaceId && workspaceRole);
  const templateWorkspaceKey = `${workspaceId ?? ""}:${clearEpochNum}`;
  const canEditNote =
    Boolean(csrf) &&
    (note?.id
      ? Boolean(
          notePermissionKey &&
            noteAccess.key === notePermissionKey &&
            noteAccess.state === "ready" &&
            noteAccess.perms?.read &&
            noteAccess.perms?.write,
        )
      : Boolean(note) && canEditWorkspace);
  canEditNoteRef.current = canEditNote;
  const sectionCopy = sectionLinksCopy(lang);
  const sectionLinkSource =
    note?.id && note.rev > 0 && canEditNote
      ? {
          noteId: note.id,
          rev: note.rev,
          canCreate: true,
          onCreated: () => notify(sectionCopy.created),
        }
      : undefined;
  const sectionBacklinksNoteId =
    note?.id && (!note.workspace_id || note.workspace_id === workspaceId) ? note.id : null;
  const sectionScopeKey = useMemo(() => {
    const readable = [
      ...notes.map((item) => `n:${item.id}`),
      ...sharedNotes.map((item) => `s:${item.id}`),
    ].sort();
    return `${workspaceId ?? ""}|${user?.id ?? ""}|${clearEpochNum}|${readable.join(",")}`;
  }, [workspaceId, user?.id, clearEpochNum, notes, sharedNotes]);
  async function copySectionHeadingLink(noteId: string, anchorId: string) {
    const params = new URLSearchParams();
    if (workspaceIdRef.current) params.set("workspace", workspaceIdRef.current);
    params.set("note", noteId);
    params.set("anchor", anchorId);
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/?${params.toString()}`);
      notify(sectionCopy.headingLinkCopied);
    } catch {
      notify(sectionCopy.unavailable);
    }
  }
  const canReadNote =
    Boolean(csrf) &&
    (note?.id
      ? Boolean(
          notePermissionKey &&
            noteAccess.key === notePermissionKey &&
            noteAccess.state === "ready" &&
            noteAccess.perms?.read,
        )
      : Boolean(note));
  const headingContextKey = [
    csrf ? "auth" : "anon",
    user?.id ?? "",
    workspaceId ?? "",
    note?.id ?? "new",
    canReadNote ? "r" : "-",
    canEditNote ? "w" : "-",
    workspaceRole ?? "",
  ].join(":");
  const headingOutline = useMemo(() => buildHeadingOutline(raw), [raw]);
  let headingView = headingState;
  if (headingPrevRef.current.key !== headingContextKey) {
    headingPrevRef.current = { key: headingContextKey, outline: headingOutline };
    if (headingView.folded.size > 0 || headingView.focus) {
      headingView = emptyHeadingViewState();
      setHeadingView(headingView);
    }
  } else if (headingPrevRef.current.outline !== headingOutline) {
    const previousOutline = headingPrevRef.current.outline;
    headingPrevRef.current = { key: headingContextKey, outline: headingOutline };
    const folded = pruneFoldState(headingView.folded, headingOutline, previousOutline);
    const focus = refreshFocusSubtree(headingView.focus, headingOutline, previousOutline);
    if (folded !== headingView.folded || focus !== headingView.focus) {
      headingView = { folded, focus };
      setHeadingView(headingView);
    }
  }
  const headingFoldSet = headingView.folded;
  const headingFocus = headingView.focus;
  const headingByOffset = useMemo(
    () => new Map(headingOutline.map((entry) => [entry.startOffset, entry])),
    [headingOutline],
  );
  headingOutlineRef.current = headingOutline;
  headingFocusRef.current = continuous ? headingFocus : null;

  function rawOffsetFromEditorSelection(rawValue: string): number | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    let element: HTMLElement | null =
      node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
    const blocksRoot = document.getElementById("blocks");
    if (!element || !blocksRoot || !blocksRoot.contains(element)) return null;
    const segment = element.closest<HTMLElement>("[data-segment-index]");
    if (!segment) return null;
    const start = Number(segment.dataset.sourceStart);
    const end = Number(segment.dataset.sourceEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (segment.dataset.kind === "raw") {
      const textarea = segment.querySelector<HTMLTextAreaElement>("textarea");
      return textarea ? start + (textarea.selectionStart ?? 0) : start;
    }
    const editor = segment.querySelector<HTMLElement>(".milkdown .editor");
    if (!editor || !editor.contains(node)) return null;
    let child: HTMLElement | null = element;
    while (child && child.parentElement !== editor) child = child.parentElement;
    if (!child) return null;
    const children = editorBlockChildren(editor);
    const index = children.indexOf(child);
    if (index < 0) return null;
    const block = editorSourceBlocks(editor, rawValue.slice(start, end))?.[index];
    if (!block) return null;
    let textOffset = 0;
    try {
      const before = document.createRange();
      before.selectNodeContents(child);
      before.setEnd(range.startContainer, range.startOffset);
      textOffset = before.toString().length;
    } catch {
      return null;
    }
    const rawBlock = rawValue.slice(start + block.from, start + block.to);
    const prefix =
      /^ {0,3}#{1,6}[ \t]+/.exec(rawBlock)?.[0].length ??
      /^ {0,3}>[ \t]?/.exec(rawBlock)?.[0].length ??
      0;
    return Math.min(rawValue.length, start + block.from + prefix + textOffset);
  }

  function restoreRawOffset(offset: number, rawValue: string) {
    const max = Math.max(0, Math.min(offset, rawValue.length));
    if (modeRef.current === "source" && source.current) {
      const textarea = source.current;
      const position = Math.min(max, textarea.value.length);
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(position, position);
      return;
    }
    const blocksRoot = document.getElementById("blocks");
    if (!blocksRoot) return;
    for (const segment of blocksRoot.querySelectorAll<HTMLElement>("[data-segment-index]")) {
      if (segment.classList.contains("heading-fold-hidden")) continue;
      const start = Number(segment.dataset.sourceStart);
      const end = Number(segment.dataset.sourceEnd);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (max < start || max > end) continue;
      if (segment.dataset.kind === "raw") {
        const textarea = segment.querySelector<HTMLTextAreaElement>("textarea");
        if (textarea) {
          textarea.focus({ preventScroll: true });
          const position = Math.min(max - start, textarea.value.length);
          textarea.setSelectionRange(position, position);
          return;
        }
      }
      const editor = segment.querySelector<HTMLElement>(".milkdown .editor");
      if (!editor) continue;
      const blocks = editorSourceBlocks(editor, rawValue.slice(start, end));
      const children = editorBlockChildren(editor);
      if (!blocks?.length || blocks.length !== children.length) continue;
      let index = blocks.findIndex(
        (block) => block && max >= start + block.from && max <= start + block.to,
      );
      if (index < 0) index = blocks.length - 1;
      const block = blocks[index];
      const child = children[index];
      if (!block || !child) continue;
      const rawBlock = rawValue.slice(start + block.from, start + block.to);
      const prefix =
        /^ {0,3}#{1,6}[ \t]+/.exec(rawBlock)?.[0].length ??
        /^ {0,3}>[ \t]?/.exec(rawBlock)?.[0].length ??
        0;
      const target = Math.max(
        0,
        Math.min(max - (start + block.from + prefix), child.textContent?.length ?? 0),
      );
      const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
      let remaining = target;
      let textNode = walker.nextNode();
      editor.focus({ preventScroll: true });
      const range = document.createRange();
      let placed = false;
      while (textNode) {
        const length = textNode.textContent?.length ?? 0;
        if (remaining <= length) {
          try {
            range.setStart(textNode, remaining);
            range.collapse(true);
            placed = true;
          } catch {}
          break;
        }
        remaining -= length;
        textNode = walker.nextNode();
      }
      if (!placed) {
        range.selectNodeContents(child);
        range.collapse(false);
      }
      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return;
    }
    blocksRoot
      .querySelector<HTMLElement>(`.blk[data-start="${max}"]`)
      ?.focus({ preventScroll: true });
  }

  function captureHeadingSnapshot(): FocusSnapshot {
    const scroll = document.querySelector<HTMLElement>("#main .scroll");
    const scrollTop = scroll?.scrollTop ?? 0;
    let caretOffset = 0;
    if (modeRef.current === "source" && source.current) {
      caretOffset = source.current.selectionStart ?? 0;
    } else {
      caretOffset = rawOffsetFromEditorSelection(raw) ?? 0;
    }
    return { caretOffset, scrollTop };
  }

  function restoreHeadingSnapshot(snapshot: FocusSnapshot) {
    let attempts = 0;
    const apply = () => {
      if (attempts === 0) {
        if (modeRef.current === "source" && source.current) {
          const position = Math.min(snapshot.caretOffset, source.current.value.length);
          source.current.focus({ preventScroll: true });
          source.current.setSelectionRange(position, position);
        } else {
          restoreRawOffset(snapshot.caretOffset, state.current.raw);
        }
      }
      const scroll = document.querySelector<HTMLElement>("#main .scroll");
      if (scroll) {
        scroll.scrollTo({ top: snapshot.scrollTop, left: scroll.scrollLeft, behavior: "auto" });
        scroll.scrollTop = snapshot.scrollTop;
      }
      attempts += 1;
      if (attempts < 4) requestAnimationFrame(apply);
    };
    requestAnimationFrame(apply);
  }

  function toggleHeadingFold(headingId: string) {
    setHeadingView((current) => ({
      ...current,
      folded: toggleFold(current.folded, headingId),
    }));
  }

  function enterHeadingFocus(headingId: string) {
    const entry = headingOutline.find((item) => item.id === headingId);
    if (!entry) return;
    const snapshot = headingView.focus ? headingView.focus.snapshot : captureHeadingSnapshot();
    const focus = computeFocusSubtree(headingOutline, headingId, snapshot);
    if (!focus) return;
    let folded = revealLineInFoldState(headingView.folded, headingOutline, entry.lineStart);
    folded = revealOffsetInFoldState(folded, headingOutline, entry.bodyStartOffset);
    setHeadingView({ folded, focus });
    if (modeRef.current === "source") changeMode("block");
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (document.querySelector("[data-heading-focus-bar]")) {
          scrollToHeadingInBlocks(raw, entry.startOffset);
        }
      }),
    );
  }

  function exitHeadingFocus() {
    const current = headingView.focus;
    if (!current) return;
    const exited = exitFocusSubtree(current);
    setHeadingView((previous) => ({ ...previous, focus: null }));
    if (exited) restoreHeadingSnapshot(exited.snapshot);
  }

  function revealHeadingTarget(targetLine?: number, targetOffset?: number): boolean {
    let folded = headingFoldSet;
    if (targetLine !== undefined) {
      folded = revealLineInFoldState(folded, headingOutline, targetLine);
    }
    if (targetOffset !== undefined) {
      folded = revealOffsetInFoldState(folded, headingOutline, targetOffset);
    }
    let focus = headingFocus;
    if (focus) {
      const focusedId = focus.headingId;
      const entry = headingOutline.find((item) => item.id === focusedId);
      const inside = Boolean(
        entry &&
          (targetLine !== undefined
            ? targetLine >= entry.lineStart && targetLine < entry.sectionEndLine
            : targetOffset !== undefined
              ? targetOffset >= entry.startOffset && targetOffset < entry.sectionEndOffset
              : true),
      );
      if (!inside) focus = null;
    }
    if (folded === headingFoldSet && focus === headingFocus) return false;
    setHeadingView({ folded, focus });
    return true;
  }

  function focusHeadingFromToc(headingId: string) {
    if (!headingOutline.some((entry) => entry.id === headingId)) return;
    enterHeadingFocus(headingId);
    setView("doc");
    setSheet(false);
  }

  function currentHeadingAtCaret(): HeadingEntry | null {
    let line: number | null = null;
    if (modeRef.current === "source" && source.current) {
      const textarea = source.current;
      const position = textarea.selectionStart ?? 0;
      const value = textarea.value.slice(0, position);
      line = (value.match(/\r\n|\r|\n/g) || []).length;
    } else {
      const offset = rawOffsetFromEditorSelection(raw);
      if (offset !== null) {
        let cursor = 0;
        const matches = raw.slice(0, offset).match(/\r\n|\r|\n/g);
        cursor = matches ? matches.length : 0;
        line = cursor;
      }
    }
    if (line === null) return null;
    for (const entry of [...headingOutlineRef.current].reverse()) {
      if (entry.lineStart <= line && line < entry.sectionEndLine) return entry;
    }
    return null;
  }
  headingEnterFocusRef.current = enterHeadingFocus;
  headingExitFocusRef.current = exitHeadingFocus;
  headingCurrentEntryRef.current = continuous ? currentHeadingAtCaret : () => null;

  function headingActionKeyDown(event: React.KeyboardEvent, run: () => void) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      run();
    }
  }

  const adoptionTargetNotes = useMemo(() => {
    const currentReadOnly =
      notePermissionKey !== "" &&
      noteAccess.key === notePermissionKey &&
      noteAccess.state === "ready" &&
      noteAccess.perms?.write !== true;
    return notes.filter(
      (item) =>
        item.id &&
        (!item.workspace_id || item.workspace_id === workspaceId) &&
        !(note?.id === item.id && currentReadOnly),
    );
  }, [note, noteAccess, notePermissionKey, notes, workspaceId]);
  const adoptionArtifactVersionNumber = Number(adoptionArtifactVersion);
  const adoptionArtifactVersionValid =
    /^[1-9][0-9]*$/.test(adoptionArtifactVersion.trim()) &&
    Number.isSafeInteger(adoptionArtifactVersionNumber) &&
    adoptionArtifactVersionNumber > 0;
  const adoptionSelectedArtifact =
    adoptionArtifacts.find(
      (artifact) =>
        artifact.id === adoptionArtifactId &&
        String(artifact.version) === adoptionArtifactVersion.trim(),
    ) ?? null;
  const adoptionTargetNote =
    adoptionTargetNotes.find((item) => item.id === adoptionTargetNoteId) ?? null;
  const adoptionTargetRevision =
    adoptionTargetNote && Number.isInteger(adoptionTargetNote.rev) && adoptionTargetNote.rev > 0
      ? adoptionTargetNote.rev
      : null;
  const adoptionPreviewCanLoad = Boolean(
    canEditWorkspace &&
      adoptionSelectedArtifact &&
      adoptionTargetNote &&
      adoptionTargetRevision !== null &&
      adoptionSearchState !== "loading" &&
      (adoptionMode === "append" || adoptionMode === "replace_body"),
  );
  useEffect(() => {
    if (!adoptionTargetNoteId) return;
    // A revision change cancels pending permission and preview reads, never a dispatched write.
    const retiredOrPending = adoptionConfirmInFlightRef.current || adoptionConfirmOutcome;
    if (
      adoptionTargetRevision === null ||
      (!retiredOrPending &&
        adoptionPreview &&
        adoptionPreview.proposal.expected_revision !== adoptionTargetRevision)
    ) {
      setAdoptionTargetNoteId("");
    }
    if (!retiredOrPending) clearAdoptionProposal();
  }, [adoptionTargetRevision, adoptionTargetNoteId]);
  const awarenessNoteId =
    note?.id && (!note.workspace_id || note.workspace_id === workspaceId) ? note.id : null;
  const awareness = useAwareness({
    api,
    authenticated: Boolean(csrf),
    sessionIdentity: user?.id ?? "",
    workspaceId,
    noteId: awarenessNoteId,
    role: workspaceRole,
    writable: canEditNote,
    displayName: chosenAwarenessDisplayName(user),
    allowInsecureLoopback:
      location.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]", "::1"].includes(location.hostname),
    settings: awarenessSettings.settings,
    reloadSettings: awarenessSettings.refresh,
  });
  const awarenessPresenceLabels = {
    regionLabel: t("awareness.presence.regionLabel"),
    unnamedParticipant: t("awareness.presence.unnamedParticipant"),
    status: {
      disabled:
        awarenessSettings.settings?.deployment_enabled === true &&
        awarenessSettings.settings?.opt_out === true
          ? t("awareness.presence.statusOptOut")
          : t("awareness.presence.statusOff"),
      connecting: t("awareness.presence.statusConnecting"),
      live: t("awareness.presence.statusLive"),
      disconnected: t("awareness.presence.statusDisconnected"),
    },
  };
  const voiceIsShared = Boolean(
    note?.id &&
      (sharedNotes.some((item) => item.id === note.id) ||
        (note.workspace_id && workspaceId && note.workspace_id !== workspaceId)),
  );
  const voiceDisabled = !note?.id || conflict || saving || !canEditNote || voiceIsShared;
  const voiceDisabledReason = !note?.id
    ? t("voice.saveFirst")
    : conflict
      ? t("voice.conflictBlocked")
      : saving
        ? t("voice.savingBlocked")
        : voiceIsShared
          ? t("voice.sharedBlocked")
          : !canEditNote
            ? t("voice.readOnlyBlocked")
            : "";
  const rows = useMemo(() => pageRows(notes, filter, closedPages), [notes, filter, closedPages]);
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
  const pinnedNotes = useMemo(
    () =>
      nav.prefs.pinned_note_ids
        .map((id) => visibleNotes.get(id))
        .filter((n): n is NoteSummary => Boolean(n)),
    [nav.prefs.pinned_note_ids, visibleNotes],
  );
  const recentNotes = useMemo(
    () =>
      nav.prefs.recent_enabled
        ? nav.prefs.recent_note_ids
            .map((id) => visibleNotes.get(id))
            .filter((n): n is NoteSummary => Boolean(n))
        : [],
    [nav.prefs.recent_enabled, nav.prefs.recent_note_ids, visibleNotes],
  );
  const settingsCapabilities = useMemo<SettingsCapabilities>(() => {
    const isGlobal = user?.is_admin === true;
    const isOwner = workspaceRole === "owner";
    const isMember = Boolean(workspaceId && workspaceRole);
    const isLegacy = isGlobal && isOwner && workspaceId === "00000000-0000-0000-0000-000000000001";
    const manualWritable = Boolean(
      note?.id &&
        settingsNotePermKey &&
        settingsNotePerms.key === settingsNotePermKey &&
        settingsNotePerms.state === "ready" &&
        settingsNotePerms.perms?.write === true,
    );
    return {
      signedIn: Boolean(csrf),
      member: isMember,
      edit: isMember && canEditWorkspace,
      owner: isMember && isOwner,
      global: isGlobal,
      legacy: isLegacy,
      manualWritable,
    };
  }, [
    canEditWorkspace,
    csrf,
    note?.id,
    settingsNotePermKey,
    settingsNotePerms,
    user?.is_admin,
    workspaceId,
    workspaceRole,
  ]);
  const childNotes = useMemo(
    () => (note?.id ? notes.filter((n) => n.parent_id === note.id) : []),
    [notes, note?.id],
  );
  const activePluginMap = useMemo(
    () => new Map(installedPlugins.filter((p) => p.enabled).map((p) => [p.id, p])),
    [installedPlugins],
  );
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
    setSettingsSearchQuery("");
    setSettingsSearchComposing(false);
    setPendingSettingJump(null);
    designFocusRef.current = true;
    accountReturnRef.current = null;
    setSettingsOpen(false);
    setView("design");
    setDrawer(false);
    setSheet(false);
  }
  function openSettingsFromAccount(
    tab: SettingsTab,
    jump?: { id: string; nestedTab?: "members" | "groups" },
  ) {
    const selector = compactSettings ? '[data-sidebar-toggle="true"]' : "#side .account";
    const visible = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
      (el) => el.getClientRects().length > 0,
    );
    accountReturnRef.current = visible ?? null;
    accountMenuHandoffRef.current = true;
    if (compactSettings) drawerSettingsHandoffRef.current = true;
    setSettingsSearchQuery("");
    setSettingsSearchComposing(false);
    setPendingSettingJump(null);
    setSettingsTab(tab);
    if (jump) {
      const serial = ++settingJumpSerial.current;
      if (jump.nestedTab) setPeopleSubTabReq({ tab: jump.nestedTab, serial });
      setPendingSettingJump({
        id: jump.id,
        tab,
        nestedTab: jump.nestedTab,
        serial,
      });
    }
    setDrawer(false);
    setSettingsOpen(true);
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

  const [beginCollectionRequest] = useState(collectionRequests);
  const currentCollection = useRef<string | null>(null);
  currentCollection.current = view === "collection" ? (activeCollection?.id ?? null) : null;

  async function openCollection(
    collectionId: string,
    reload = false,
    options: { viewId?: string | null; q?: string } = {},
  ): Promise<Collection | null> {
    if (reload && currentCollection.current !== collectionId) return null;
    const wsId = workspaceIdRef.current;
    const applyResponse = beginCollectionRequest(
      collectionId,
      reload ? "reload" : "navigation",
      wsId ?? "",
    );
    const epoch = reload ? contextEpoch.current : ++contextEpoch.current;
    if (!reload) beginVoiceNavigation(epoch);
    try {
      const fresh = await collectionsClient.get(collectionId, currentLanguage());
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return null;
      if (reload && currentCollection.current !== collectionId) return null;
      if (!applyResponse()) return null;
      currentCollection.current = collectionId;
      setActiveCollection(fresh);
      setCollections((list) => list.map((item) => (item.id === collectionId ? fresh : item)));
      if (!reload) {
        setCollectionEntryView(options);
        setView("collection");
        setDrawer(false);
      }
      return fresh;
    } finally {
      if (!reload) settleVoiceNavigation(epoch);
    }
  }

  async function createNewCollection(payload: {
    name: string;
    template: "tasks" | "wiki_hub" | "blank";
    description?: string;
    seed_samples?: boolean;
    create_documents?: boolean;
  }) {
    const wsId = workspaceIdRef.current;
    const epoch = clearEpoch.current;
    const created = await collectionsClient.create({
      ...payload,
      create_documents: payload.create_documents ?? true,
      lang: currentLanguage(),
    });
    if (wsId !== workspaceIdRef.current || epoch !== clearEpoch.current) return;
    pendingCollectionIds.current.add(created.id);
    setCollections((list) => [created, ...list.filter((item) => item.id !== created.id)]);
    setCreateCollectionOpen(false);
    notify(t("collections.createdToast"));
    void openCollection(created.id).catch((err) => {
      if (wsId === workspaceIdRef.current && epoch === clearEpoch.current) {
        notify(t("collections.openFailed", { message: formatError(err) }), {
          label: t("common.retry"),
          run: () => {
            if (wsId === workspaceIdRef.current && epoch === clearEpoch.current) {
              void openCollection(created.id).catch((e) => notify(formatError(e)));
            }
          },
        });
      }
    });
    void refreshNotes();
  }

  async function removeCollection(
    collectionArg: Collection,
    expected: { collection_rev: number; content_rev: number },
  ) {
    const collectionId = collectionArg.id;
    const epoch = contextEpoch.current;
    const wsId = workspaceIdRef.current;
    try {
      await collectionsClient.remove(collectionId, {
        expected_collection_rev: expected.collection_rev,
        expected_content_rev: expected.content_rev,
      });
    } catch (err) {
      if (epoch === contextEpoch.current && wsId === workspaceIdRef.current) {
        notify(formatError(err));
      }
      throw err;
    }
    if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
    pendingCollectionIds.current.delete(collectionId);
    setCollections((list) => list.filter((item) => item.id !== collectionId));
    if (activeCollection?.id === collectionId) {
      setActiveCollection(null);
      setCollectionEntryView({});
      setView((current) => (current === "collection" ? "doc" : current));
    }
    await refresh();
    notify(t("collections.deletedToast"));
  }

  function updateCollectionState(updated: Collection) {
    setActiveCollection((current) => (current && current.id === updated.id ? updated : current));
    setCollections((list) =>
      list.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
    );
  }

  function applyCollectionRevisions(collectionId: string, rev: number, contentRev: number) {
    setActiveCollection((current) =>
      current && current.id === collectionId
        ? { ...current, rev, content_rev: contentRev }
        : current,
    );
    setCollections((list) =>
      list.map((item) =>
        item.id === collectionId ? { ...item, rev, content_rev: contentRev } : item,
      ),
    );
  }

  async function reloadActiveCollection(): Promise<Collection | null> {
    const id = currentCollection.current;
    if (!id) return null;
    const wsId = workspaceIdRef.current;
    const epoch = clearEpoch.current;
    const fresh = await collectionsClient.get(id, currentLanguage());
    if (wsId !== workspaceIdRef.current || epoch !== clearEpoch.current) return null;
    if (currentCollection.current !== id) return null;
    setActiveCollection((current) => (current && current.id === id ? fresh : current));
    setCollections((list) => list.map((item) => (item.id === id ? { ...item, ...fresh } : item)));
    return fresh;
  }

  function replaceAgentMarkdown(md: string) {
    if (!note) startNote("");
    setRaw(md);
    notify(t("agent.replacedToast"));
  }

  async function closeOpenTab(tabId: string) {
    if (savingRef.current || composingRef.current) return;
    const target = sessionTabs.open.find((tab) => tab.id === tabId);
    if (!target || target.pinned) return;
    const {
      state: nextState,
      nextActiveId,
      closed,
    } = closeSessionTab(sessionTabs, tabId, note?.id ?? null);
    if (!closed) return;
    if (note?.id !== tabId) {
      setSessionTabs(nextState);
      return;
    }
    if (nextActiveId) {
      const opened = await openNote(nextActiveId);
      if (opened) setSessionTabs(nextState);
      return;
    }
    const previousRaw = state.current.raw;
    let flushed = previousRaw;
    try {
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    } catch {
      return;
    }
    if (
      (state.current.dirty || conflictRef.current || flushed !== previousRaw) &&
      !confirm(t("dialogs.discardBeforeNavigate"))
    ) {
      return;
    }
    contextEpoch.current++;
    invalidateVoiceSession();
    clearVoiceNavigationPending();
    setSessionTabs(nextState);
    state.current = { note: null, raw: "", dirty: false };
    setNote(null);
    setRawState("");
    setDirty(false);
    setConflict(false);
  }
  async function closeOtherTabs(keepId: string) {
    if (savingRef.current || composingRef.current) return;
    const {
      state: nextState,
      nextActiveId,
      removedIds,
    } = closeOtherSessionTabs(sessionTabs, keepId, note?.id ?? null);
    if (removedIds.length === 0) return;
    const activeRemoved = Boolean(note?.id && removedIds.includes(note.id));
    if (activeRemoved && nextActiveId) {
      const opened = await openNote(nextActiveId);
      if (!opened) return;
    }
    setSessionTabs(nextState);
  }
  function toggleTabPin(tabId: string) {
    const { state: nextState, limited } = togglePinSessionTab(sessionTabs, tabId);
    if (limited) {
      notify(t("tabs.pinLimit"));
      return;
    }
    setSessionTabs(nextState);
  }
  async function reopenClosedTab() {
    if (savingRef.current || composingRef.current) return;
    const reopenId = popReopenTabId(sessionTabs);
    if (!reopenId) {
      notify(t("tabs.reopenUnavailable"));
      return;
    }
    try {
      const opened = await openNote(reopenId);
      if (opened) {
        setSessionTabs((prev) => dropClosedTabId(prev, reopenId));
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "status" in err ? (err as { status?: number }).status : 0;
      if (status === 403 || status === 404) {
        setSessionTabs((prev) => dropClosedTabId(prev, reopenId));
      }
      notify(formatError(err));
    }
  }

  function insertAgentMarkdown(md: string) {
    if (!note) startNote("");
    const current = window.wikiFlushBlock?.() ?? state.current.raw;
    const eol = MD.eol(current);
    const sep = !current ? "" : current.endsWith(eol + eol) ? "" : eol + eol;
    setRaw(current + sep + md);
    notify(t("agent.insertedToast"));
  }

  function insertVoiceText(text: string, originEpoch: number): boolean {
    if (!text.trim()) return false;
    const epoch = originEpoch;
    const wsId = workspaceIdRef.current;
    const noteId = state.current.note?.id;
    if (
      epoch !== contextEpoch.current ||
      !wsId ||
      !noteId ||
      !canEditNoteRef.current ||
      conflictRef.current ||
      savingRef.current
    )
      return false;
    const noteWorkspace = state.current.note?.workspace_id;
    if (noteWorkspace && noteWorkspace !== wsId) return false;
    if (sharedNotes.some((item) => item.id === noteId)) return false;
    const previousRaw = state.current.raw;
    let flushed = previousRaw;
    try {
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    } catch {
      return false;
    }
    if (
      epoch !== contextEpoch.current ||
      wsId !== workspaceIdRef.current ||
      state.current.note?.id !== noteId ||
      !canEditNoteRef.current ||
      conflictRef.current ||
      savingRef.current
    ) {
      return false;
    }
    const eol = MD.eol(flushed);
    const sep = !flushed
      ? ""
      : flushed.endsWith(eol + eol)
        ? ""
        : flushed.endsWith(eol)
          ? eol
          : eol + eol;
    const next = flushed + sep + text;
    const selection =
      modeRef.current === "source" && source.current
        ? {
            start: source.current.selectionStart,
            end: source.current.selectionEnd,
            direction: source.current.selectionDirection ?? "none",
          }
        : null;
    if (selection) pendingSourceSelectionRef.current = selection;
    recordEdit(history.current, flushed);
    setRaw(next, { record: false });
    return true;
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
      ...(canEditWorkspace
        ? [
            {
              id: "core.new-collection",
              label: t("collections.newCollection"),
              category: t("palette.catCore"),
              icon: "table",
              run: () => setCreateCollectionOpen(true),
            },
          ]
        : []),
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
        id: "core.theme",
        label: t("palette.cmdToggleTheme"),
        category: t("palette.catCore"),
        icon: theme === "dark" ? "sun" : "moon",
        run: () => setTheme((prev) => (prev === "dark" ? "light" : "dark")),
      },
      ...(sessionTabs.closed.length > 0
        ? [
            {
              id: "tabs.reopen",
              label: t("tabs.reopen"),
              category: t("palette.catCore"),
              icon: "undo",
              searchTerms: ["닫은 탭", "reopen", "tab", "restore"],
              run: () => void reopenClosedTab(),
            },
          ]
        : []),
    ];
    const paletteTarget = note
      ? {
          targetKind: (note.id ? "saved" : "draft") as PageActionTargetKind,
          noteId: note.id,
          rev: note.rev,
          title: note.title,
          epoch: contextEpoch.current,
          workspaceId,
          sessionId: user?.id ?? "",
          localWorkspace: note.id
            ? note.workspace_id
              ? note.workspace_id === workspaceId
              : visibleNotes.has(note.id)
            : true,
          hasVisibleSummary: Boolean(note.id && visibleNotes.has(note.id)),
        }
      : {
          targetKind: "none" as PageActionTargetKind,
          noteId: null,
          rev: 0,
          title: "",
          epoch: contextEpoch.current,
          workspaceId,
          sessionId: user?.id ?? "",
          localWorkspace: true,
          hasVisibleSummary: false,
        };
    const palettePermState =
      paletteTarget.targetKind === "saved"
        ? palettePerms.key === palettePermKey
          ? palettePerms.state
          : "loading"
        : "ready";
    const palettePermValue = palettePerms.key === palettePermKey ? palettePerms.perms : null;
    const koT = i18n.getFixedT("ko");
    const enT = i18n.getFixedT("en");
    const projected = resolvePageActions(
      buildActionContext(paletteTarget, palettePermState, palettePermValue),
      "palette",
    );
    for (const action of projected) {
      if (!action.enabled) continue;
      list.push({
        id: action.id,
        label: t(action.labelKey),
        category: t("palette.catCore"),
        icon: action.icon,
        shortcut: action.shortcut === "move" && moveShortcutSupported ? "⌘⇧P" : undefined,
        searchTerms: [koT(action.labelKey), enT(action.labelKey), ...action.aliases],
        run: () => dispatchPageAction(action.id, paletteTarget),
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
    i18n,
    lang,
    theme,
    note,
    user?.id,
    workspaceId,
    workspaceRole,
    visibleNotes,
    pinned,
    nav.status,
    nav.prefs.pinned_note_ids,
    sessionTabs.closed.length,
    dirty,
    conflict,
    saving,
    moveShortcutSupported,
    palettePermKey,
    palettePerms,
    canEditWorkspace,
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
    const desired = !pinned.has(id);
    if (nav.status !== "ready") {
      notify(t("navigation.saveFailed"));
      return;
    }
    if (desired && nav.prefs.pinned_note_ids.length >= MAX_PINNED_NOTES) {
      notify(t("navigation.limit"));
      return;
    }
    nav.setFavorite(id, desired, (ok) => {
      if (!ok) notify(t("navigation.saveFailed"));
    });
  }
  function pageActions(n: NoteSummary, titleId: string) {
    return (
      <button
        type="button"
        className="btn icon row-action"
        aria-label={t("pageActions.triggerLabel")}
        aria-describedby={titleId}
        onClick={(e) => {
          e.stopPropagation();
          openPageActions("tree", n, e.currentTarget);
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <Icon name="more" />
      </button>
    );
  }
  function renderNewPageMenu(
    variant: "icon" | "button" | "tab",
    options: {
      label?: string;
      splitLabel?: string;
      primaryLabel?: string;
      primaryClassName?: string;
    } = {},
  ) {
    return (
      <NewPageMenu
        client={noteTemplatesClient}
        workspaceKey={templateWorkspaceKey}
        getEpoch={() => contextEpoch.current}
        isMember={workspaceMember}
        canCreate={canEditWorkspace}
        variant={variant}
        label={options.label}
        splitLabel={options.splitLabel ?? templateTr("noteTemplates.splitLabel")}
        primaryLabel={options.primaryLabel}
        primaryClassName={options.primaryClassName}
        refreshToken={templateRefreshToken}
        onBlank={create}
        onManage={openTemplateManager}
        onApplyQuick={quickApplyTemplate}
        onPromptTitle={openTemplateTitlePrompt}
        onNotify={notify}
        onSelectIntent={() => {
          setDrawer(false);
          setSheet(false);
        }}
      />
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
        </div>

        <div className="nav-scroll">
          {view === "agent" && (
            <section className="nav-group nav-chats" aria-label={t("agent.recent")}>
              <div className="nav-section">
                <span>{t("agent.recent")}</span>
                <button
                  className="btn icon"
                  disabled={agentChat.running || chatSessions.mutating}
                  aria-label={t("agent.newChat")}
                  onClick={() => {
                    chatSessions.startNewDraft();
                    agentChat.setMessages([]);
                    agentChat.setPrompt("");
                    agentChat.setExpandedSteps(new Set());
                    setDrawer(false);
                  }}
                >
                  <Icon name="plus" />
                </button>
              </div>
              {chatSessions.loading && chatSessions.sessions.length === 0 && (
                <div className="chat-sessions-empty">{t("agent.sessionsLoading")}</div>
              )}
              {!chatSessions.loading && chatSessions.sessions.length === 0 && (
                <div className="nav-quick-item active" aria-current="true">
                  <Icon name="spark" />
                  <span>{agentChat.messages[0]?.prompt || t("agent.newChat")}</span>
                </div>
              )}
              {chatSessions.sessions.map((s) => {
                const isAct = chatSessions.activeSession?.id === s.id;
                return (
                  <div key={s.id} className={"nav-chat-row" + (isAct ? " is-active" : "")}>
                    <button
                      type="button"
                      className={"nav-quick-item" + (isAct ? " active" : "")}
                      aria-current={isAct ? "true" : undefined}
                      disabled={agentChat.running}
                      onClick={() => {
                        void chatSessions.openSession(s.id);
                        setDrawer(false);
                      }}
                    >
                      <Icon name={isAct ? "spark" : "clock"} />
                      <span>{s.title}</span>
                    </button>
                    <button
                      type="button"
                      className="nav-chat-del"
                      disabled={agentChat.running || chatSessions.mutating}
                      aria-label={t("agent.deleteSession")}
                      title={t("agent.deleteSession")}
                      onClick={() => {
                        if (!confirm(t("agent.deleteSessionConfirm"))) return;
                        void chatSessions.deleteSession(s.id).then((ok) => {
                          if (
                            ok &&
                            isAct &&
                            chatSessions.getContext().active === null &&
                            !chatSessions.isNavigationDivergent()
                          ) {
                            agentChat.setMessages([]);
                            agentChat.setExpandedSteps(new Set());
                          }
                        });
                      }}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                );
              })}
            </section>
          )}
          {(() => {
            const isCollapsed = (id: SectionId) => nav.prefs.section_collapsed.includes(id);
            const isHidden = (id: SectionId) => nav.prefs.section_hidden.includes(id);
            const toggleCol = (id: SectionId) => {
              if (nav.status === "ready") nav.setSectionCollapsed(id, !isCollapsed(id));
              else if (id === "shared") setSharedClosed((prev) => !prev);
            };
            const sections: Record<SectionId, React.ReactNode> = {
              favorites:
                !isHidden("favorites") && (pinnedNotes.length > 0 || nav.status === "error") ? (
                  <section
                    key="favorites"
                    className="nav-group"
                    aria-label={t("navigation.favorites")}
                  >
                    <button
                      type="button"
                      className="nav-section"
                      aria-expanded={!isCollapsed("favorites")}
                      onClick={() => toggleCol("favorites")}
                    >
                      <Icon name="chev" />
                      <span>{t("navigation.favorites")}</span>
                      <span className="nav-count">{pinnedNotes.length}</span>
                    </button>
                    {!isCollapsed("favorites") && (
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
                                <Icon name="star" />
                              )}
                              <span id={`${prefix}-pin-${n.id}`} lang="">
                                {n.title}
                              </span>
                            </button>
                            {pageActions(n, `${prefix}-pin-${n.id}`)}
                          </li>
                        ))}
                        {!pinnedNotes.length && nav.status === "error" && (
                          <li className="pin-hint">
                            <button
                              type="button"
                              className="nav-recent-more"
                              onClick={() => void nav.retry()}
                            >
                              {t("navigation.saveFailed")} · {t("navigation.retry")}
                            </button>
                          </li>
                        )}
                      </ul>
                    )}
                  </section>
                ) : null,
              recent:
                !isHidden("recent") && nav.prefs.recent_enabled && recentNotes.length > 0 ? (
                  <section key="recent" className="nav-group" aria-label={t("navigation.recent")}>
                    <button
                      type="button"
                      className="nav-section"
                      aria-expanded={!isCollapsed("recent")}
                      onClick={() => toggleCol("recent")}
                    >
                      <Icon name="chev" />
                      <span>{t("navigation.recent")}</span>
                      <span className="nav-count">{recentNotes.length}</span>
                    </button>
                    {!isCollapsed("recent") && (
                      <ul className="nav-compact-list">
                        {recentNotes.slice(0, RECENT_PREVIEW_COUNT).map((n) => (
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
                                <Icon name="clock" />
                              )}
                              <span id={`${prefix}-recent-${n.id}`} lang="">
                                {n.title}
                              </span>
                            </button>
                            {pageActions(n, `${prefix}-recent-${n.id}`)}
                          </li>
                        ))}
                        {recentNotes.length > RECENT_PREVIEW_COUNT && (
                          <li>
                            <button
                              type="button"
                              className="nav-recent-more"
                              onClick={() => {
                                setDrawer(false);
                                setRecentAllOpen(true);
                              }}
                            >
                              {t("navigation.showAll")} ({recentNotes.length})
                            </button>
                          </li>
                        )}
                      </ul>
                    )}
                  </section>
                ) : null,
              shared:
                !isHidden("shared") && sharedNotes.length > 0 ? (
                  <section
                    key="shared"
                    className="nav-group"
                    aria-label={t("sidebar.sharedWithMeAriaLabel")}
                  >
                    <button
                      type="button"
                      className="nav-section"
                      aria-expanded={
                        nav.status === "ready" ? !isCollapsed("shared") : !sharedClosed
                      }
                      onClick={() => toggleCol("shared")}
                    >
                      <Icon name="chev" />
                      <span>{t("sidebar.sharedWithMe")}</span>
                      <span className="nav-count">{sharedNotes.length}</span>
                    </button>
                    {!(nav.status === "ready" ? isCollapsed("shared") : sharedClosed) && (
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
                ) : null,
              collections: !isHidden("collections") ? (
                <CollectionSidebar
                  key="collections"
                  collections={collections}
                  collapsed={isCollapsed("collections")}
                  onToggleCollapsed={() => toggleCol("collections")}
                  activeCollectionId={view === "collection" ? (activeCollection?.id ?? null) : null}
                  canEdit={canEditWorkspace}
                  loading={collectionsLoading}
                  error={collectionsError}
                  hasMore={collectionCursor !== null}
                  onLoadMore={() => {
                    if (collectionCursor) void loadCollections(collectionCursor);
                  }}
                  onRetry={() => void safe(() => refresh())()}
                  onCreate={() => {
                    setDrawer(false);
                    setCreateCollectionOpen(true);
                  }}
                  onOpenCollection={(id) => {
                    setDrawer(false);
                    void safe(() => openCollection(id))();
                  }}
                />
              ) : null,
              pages: !isHidden("pages") ? (
                <section
                  key="pages"
                  className="nav-group pages-group"
                  aria-busy={notesRefreshBusy || undefined}
                >
                  <div className="nav-section workspace-section">
                    <span>{t("sidebar.pagesHeading")}</span>
                    <span className="nav-count">{notes.length}</span>
                    {notes.length > 0 && (
                      <Button
                        icon="search"
                        label={t("sidebar.toggleFilter")}
                        className={
                          "icon section-icon-btn" + (filterOpen || filter ? " active" : "")
                        }
                        onClick={() => {
                          if (filterOpen && !filter) setFilterOpen(false);
                          else if (filterOpen && filter) {
                            setFilter("");
                            setFilterOpen(false);
                          } else setFilterOpen(true);
                        }}
                      />
                    )}
                    {workspaceMember &&
                      renderNewPageMenu("icon", {
                        primaryLabel: templateTr("noteTemplates.splitLabel"),
                      })}
                  </div>

                  {notesRefreshError && (
                    <div
                      className="db-sidebar-error"
                      role="alert"
                      data-notes-refresh-state={notesRefreshBusy ? "busy" : "error"}
                    >
                      <span>
                        {t("sidebar.notesRefreshFailed")}: {notesRefreshError}
                      </span>
                      <button
                        type="button"
                        className="btn line"
                        disabled={notesRefreshBusy}
                        onClick={() => void refreshNotes()}
                      >
                        {notesRefreshBusy ? t("collections.loading") : t("common.retry")}
                      </button>
                    </div>
                  )}

                  {(filterOpen || filter) && (
                    <div className="filter">
                      <label
                        className="vh"
                        id={`${prefix}-filter-label`}
                        htmlFor={`${prefix}-filter`}
                      >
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
                      let items = [
                          ...e.currentTarget.querySelectorAll<HTMLElement>("[role=treeitem]"),
                        ],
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
                            "doc" +
                            (isDropTarget ? " drop-over" : "") +
                            (isDragging ? " dragging" : "")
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
                                [
                                  ...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>(
                                    ".doc",
                                  ),
                                ]
                                  .find((item) => item.dataset.parentId === n.id)
                                  ?.focus();
                            }
                            if (e.key === "ArrowLeft") {
                              e.preventDefault();
                              if (row.hasChildren && row.expanded && !filter)
                                togglePage(n.id, false);
                              else if (row.parentId)
                                [
                                  ...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>(
                                    ".doc",
                                  ),
                                ]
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
                        {workspaceMember &&
                          renderNewPageMenu("button", {
                            label: t("sidebar.createFirstPage"),
                            primaryLabel: t("sidebar.createFirstPage"),
                          })}
                      </li>
                    )}
                  </ul>
                </section>
              ) : null,
            };
            return nav.prefs.section_order.map((secId) => sections[secId]);
          })()}
        </div>

        <footer className="nav-footer-bar">
          <button
            className="nav-quick-item"
            onClick={() => {
              setDrawer(false);
              setTrashOpen(true);
            }}
          >
            <span className="page-emoji" aria-hidden="true">
              <Icon name="trash" />
            </span>
            <span>{t("trash.title")}</span>
          </button>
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
            {(() => {
              const displayName = (user?.display_name || "").trim();
              const username = (user?.username || "").trim();
              const accountNameText = displayName || username || t("common.account");
              const initialSource = displayName || username || "G";
              const accountInitial = (Array.from(initialSource)[0] || "G").toUpperCase();
              const accountRole =
                workspaceRole ?? workspaces.find((w) => w.id === workspaceId)?.role ?? null;
              return (
                <Menu.Root>
                  <Menu.Trigger className="btn account" aria-label={t("sidebar.accountMenuLabel")}>
                    <span className="settings-avatar" aria-hidden="true">
                      {accountInitial}
                    </span>
                    <span className="account-trigger-text">
                      <span className="account-trigger-ws">{activeWorkspaceName}</span>
                      <span className="account-trigger-user">{accountNameText}</span>
                    </span>
                    <span className="account-trigger-chev" aria-hidden="true">
                      <Icon name="chev" />
                    </span>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content
                      className="pop account-menu"
                      side="top"
                      align="start"
                      sideOffset={6}
                      collisionPadding={8}
                      onCloseAutoFocus={(e) => {
                        if (accountMenuHandoffRef.current) {
                          e.preventDefault();
                          accountMenuHandoffRef.current = false;
                        }
                      }}
                    >
                      <Menu.Label className="account-menu-head">
                        <span className="settings-avatar" aria-hidden="true">
                          {accountInitial}
                        </span>
                        <div className="account-menu-head-text">
                          <b>{activeWorkspaceName}</b>
                          {accountRole && <span>{t(`roles.${accountRole}`)}</span>}
                        </div>
                      </Menu.Label>
                      <Menu.Item className="it" onSelect={() => openSettingsFromAccount("general")}>
                        <Icon name="gear" /> {t("common.settings")}
                      </Menu.Item>
                      {settingsCapabilities.owner && (
                        <Menu.Item
                          className="it"
                          onSelect={() =>
                            openSettingsFromAccount("members", {
                              id: "members.invite",
                              nestedTab: "members",
                            })
                          }
                        >
                          <Icon name="link" /> {t("sidebar.inviteMembers")}
                        </Menu.Item>
                      )}
                      <Menu.Separator className="sep" />
                      <Menu.Label className="account-menu-identity">
                        {!displayName && !username ? (
                          <span>{t("sidebar.currentSession")}</span>
                        ) : (
                          <>
                            {displayName && <b>{displayName}</b>}
                            {username && username !== displayName && <span>@{username}</span>}
                          </>
                        )}
                      </Menu.Label>
                      <Menu.RadioGroup value={workspaceId ?? ""}>
                        {workspaces.map((w) => (
                          <Menu.RadioItem
                            key={w.id}
                            value={w.id}
                            textValue={w.name}
                            className="it ws-item"
                            onSelect={() => {
                              if (w.id === workspaceId) return;
                              void safe(async () => {
                                const switched = await switchWorkspace(w.id);
                                if (switched) setDrawer(false);
                              })();
                            }}
                          >
                            <span className="ws-item-name">{w.name}</span>
                            <span className="ws-role-pill">{t(`roles.${w.role}`)}</span>
                            <Menu.ItemIndicator className="ws-check">
                              <Icon name="ok" />
                            </Menu.ItemIndicator>
                          </Menu.RadioItem>
                        ))}
                      </Menu.RadioGroup>
                      {settingsCapabilities.signedIn && (
                        <Menu.Item
                          className="it"
                          onSelect={() =>
                            openSettingsFromAccount("workspace", { id: "workspace.create" })
                          }
                        >
                          <Icon name="plus" /> {t("sidebar.newWorkspaceAction")}
                        </Menu.Item>
                      )}
                      <Menu.Separator className="sep" />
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
                          setDrawer(false);
                          chatSessions.clearAllPending();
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
              );
            })()}
          </div>
        </footer>
      </div>
    );
  }
  function onAgentProposalApplied(preview: ProposalAppliedTarget) {
    const kind = preview.kind;
    const templateMutation =
      kind === "create_note_template" ||
      kind === "update_note_template" ||
      kind === "delete_note_template";
    const templateApply = kind === "create_page_from_template";
    const noteId =
      kind === "update_page" || kind === "move_page" || kind === "trash_page"
        ? preview.target_id
        : "";
    const collectionId = preview.collection?.id ?? "";
    const epoch = contextEpoch.current;
    const wsId = workspaceIdRef.current;
    void (async () => {
      try {
        await refresh();
      } catch (e) {
        notify(formatError(e));
        return;
      }
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
      if (templateMutation) {
        bumpTemplateRefresh();
        return;
      }
      if (templateApply) {
        await loadCollections();
        await reloadActiveCollection().catch(() => {});
        bumpTemplateRefresh();
        return;
      }
      if (collectionId && currentCollection.current === collectionId) {
        try {
          await openCollection(collectionId, true);
        } catch (e) {
          notify(formatError(e));
        }
      }
      if (!noteId || state.current.note?.id !== noteId) return;
      let flushed = state.current.raw;
      try {
        flushed = window.wikiFlushBlock?.() ?? state.current.raw;
      } catch {
        flushed = "\u0000";
      }
      if (
        state.current.dirty ||
        conflictRef.current ||
        savingRef.current ||
        composingRef.current ||
        flushed !== state.current.raw
      ) {
        notify(t("agent.proposalDirtyNote"));
        return;
      }
      if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
      if (kind === "trash_page") {
        setNote(null);
        setRawState("");
        setDirty(false);
        setConflict(false);
        return;
      }
      try {
        const fresh = await api<Note>(`/notes/${encodeURIComponent(noteId)}`);
        if (epoch !== contextEpoch.current || wsId !== workspaceIdRef.current) return;
        if (state.current.note?.id !== noteId) return;
        let freshFlush = state.current.raw;
        try {
          freshFlush = window.wikiFlushBlock?.() ?? state.current.raw;
        } catch {
          freshFlush = "\u0000";
        }
        if (
          state.current.dirty ||
          conflictRef.current ||
          savingRef.current ||
          composingRef.current ||
          freshFlush !== state.current.raw
        ) {
          notify(t("agent.proposalDirtyNote"));
          return;
        }
        setNote(fresh);
        setRawState(fresh.body);
        setDirty(false);
        setConflict(false);
      } catch (e) {
        notify(formatError(e));
      }
    })();
  }

  function agentPanel(full: boolean) {
    return (
      <AgentPanel
        key={workspaceId}
        chat={agentChat}
        sessions={chatSessions}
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
        dirty={dirty}
        saving={saving}
        conflict={conflict}
        onActionApplied={onAgentProposalApplied}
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
                  const entry = headingByOffset.get(b.start);
                  const folded = entry ? headingFoldSet.has(entry.id) : false;
                  const focused = Boolean(entry && headingFocus?.headingId === entry.id);
                  return (
                    <li key={b.start}>
                      <div className="toc-row">
                        <button
                          type="button"
                          className="toc-heading-link"
                          style={{ "--d": level } as React.CSSProperties}
                          onClick={(event) => {
                            if (entry) {
                              revealHeadingTarget(entry.lineStart, entry.bodyStartOffset);
                            }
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
                        {continuous && entry && (
                          <>
                            <span
                              role="button"
                              tabIndex={0}
                              className="toc-heading-action toc-heading-fold"
                              data-heading-control="fold"
                              data-heading-id={entry.id}
                              aria-expanded={!folded}
                              aria-label={t(
                                folded ? "headings.expandNamed" : "headings.collapseNamed",
                                { title: headingText },
                              )}
                              title={t(folded ? "headings.expandNamed" : "headings.collapseNamed", {
                                title: headingText,
                              })}
                              onClick={(event) => {
                                event.stopPropagation();
                                toggleHeadingFold(entry.id);
                              }}
                              onKeyDown={(event) =>
                                headingActionKeyDown(event, () => toggleHeadingFold(entry.id))
                              }
                            >
                              <span aria-hidden="true">{folded ? "▸" : "▾"}</span>
                            </span>
                            <span
                              role="button"
                              tabIndex={0}
                              className="toc-heading-action toc-heading-focus"
                              data-heading-control="focus"
                              data-heading-id={entry.id}
                              data-focused={focused ? "true" : undefined}
                              aria-current={focused ? "true" : undefined}
                              aria-label={t("headings.focusNamed", { title: headingText })}
                              title={t("headings.focusNamed", { title: headingText })}
                              onClick={(event) => {
                                event.stopPropagation();
                                focusHeadingFromToc(entry.id);
                              }}
                              onKeyDown={(event) =>
                                headingActionKeyDown(event, () => focusHeadingFromToc(entry.id))
                              }
                            >
                              <span aria-hidden="true">◎</span>
                            </span>
                          </>
                        )}
                      </div>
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
            <SectionBacklinksPanel
              key={`${sectionScopeKey}|${sectionBacklinksNoteId ?? ""}|${note?.rev ?? 0}`}
              api={api}
              noteId={sectionBacklinksNoteId}
              noteRev={note?.rev ?? null}
              workspaceKey={sectionScopeKey}
              suppressed={sectionBacklinksSuppressed}
              onOpenNote={(id) => void safe(() => openInspectedNote(id))()}
              onCopyHeadingLink={(anchorId) => {
                if (sectionBacklinksNoteId)
                  void safe(() => copySectionHeadingLink(sectionBacklinksNoteId, anchorId))();
              }}
              onResolveAnchor={(anchorId) => {
                if (!sectionBacklinksNoteId) return;
                setSheet(false);
                setSectionJumpTarget(null);
                setSectionJumpRequest({
                  noteId: sectionBacklinksNoteId,
                  anchorId,
                  epoch: contextEpoch.current,
                  attempt: ++sectionJumpSeq.current,
                });
              }}
              onNotify={notify}
            />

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

            <KnowledgeSection
              title={t("adoption.sectionTitle")}
              adoptionPreview={{
                preview: adoptionTargetNote ? adoptionPreview : null,
                unavailable: adoptionUnavailable,
                currentRevision: adoptionTargetRevision ?? undefined,
                targetTitle: adoptionTargetNote?.title,
                confirmPending: adoptionConfirmPending,
                confirmOutcome: adoptionConfirmOutcome,
                onConfirm: confirmAdoption,
              }}
            >
              <div
                className="adoption-picker"
                data-adoption-picker="true"
                data-adoption-search-state={adoptionSearchState}
                data-adoption-preview-busy={String(adoptionPreviewBusy)}
              >
                {!canEditWorkspace && (
                  <p className="adoption-muted" role="status" data-adoption-edit-required="true">
                    {t("adoption.pickerEditRequired")}
                  </p>
                )}
                {adoptionUnavailable ? (
                  <div
                    className="adoption-banner is-off"
                    role="status"
                    data-adoption-picker-disabled="true"
                  >
                    <b>{t("adoption.unavailableHeading")}</b>
                    <p>{t("adoption.unavailableBody")}</p>
                  </div>
                ) : (
                  <>
                    <form
                      className="adoption-search"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void searchAdoptionArtifacts();
                      }}
                    >
                      <label className="adoption-field">
                        <span>{t("adoption.pickerSearchLabel")}</span>
                        <input
                          type="search"
                          value={adoptionArtifactQuery}
                          placeholder={t("adoption.pickerSearchPlaceholder")}
                          disabled={
                            adoptionConfirmPending ||
                            !canEditWorkspace ||
                            adoptionSearchState === "loading"
                          }
                          onChange={(event) => setAdoptionArtifactQuery(event.target.value)}
                          data-adoption-query="true"
                          maxLength={500}
                        />
                      </label>
                      <button
                        type="submit"
                        className="btn line"
                        disabled={
                          adoptionConfirmPending ||
                          !canEditWorkspace ||
                          adoptionSearchState === "loading"
                        }
                        data-adoption-search="true"
                      >
                        {adoptionSearchState === "loading"
                          ? t("adoption.pickerSearching")
                          : t("adoption.pickerSearchButton")}
                      </button>
                    </form>
                    {adoptionSearchState === "error" && (
                      <p className="adoption-error" role="alert">
                        {adoptionSearchError}
                      </p>
                    )}
                    {adoptionSearchState === "ready" && adoptionArtifacts.length === 0 && (
                      <p className="adoption-muted" role="status">
                        {t("adoption.pickerNoResults")}
                      </p>
                    )}
                    <label className="adoption-field">
                      <span>{t("adoption.pickerResultsLabel")}</span>
                      <select
                        value={adoptionSelectedArtifact ? adoptionArtifactId : ""}
                        disabled={
                          adoptionConfirmPending ||
                          !canEditWorkspace ||
                          adoptionArtifacts.length === 0
                        }
                        data-adoption-artifact="true"
                        onChange={(event) => {
                          const nextId = event.target.value;
                          const next = adoptionArtifacts.find((item) => item.id === nextId);
                          setAdoptionArtifactId(nextId);
                          setAdoptionArtifactVersion(next ? String(next.version) : "");
                          clearAdoptionProposal();
                        }}
                      >
                        <option value="">{t("adoption.pickerSelectArtifact")}</option>
                        {adoptionArtifacts.map((artifact) => (
                          <option key={`${artifact.id}:${artifact.version}`} value={artifact.id}>
                            {artifact.payload.title} · v{artifact.version} · {artifact.kind}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="adoption-field">
                      <span>{t("adoption.pickerVersionLabel")}</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        inputMode="numeric"
                        value={adoptionArtifactVersion}
                        disabled={adoptionConfirmPending || !canEditWorkspace}
                        data-adoption-artifact-version="true"
                        onChange={(event) => {
                          const nextVersion = event.target.value;
                          setAdoptionArtifactVersion(nextVersion);
                          if (
                            adoptionArtifactId &&
                            !adoptionArtifacts.some(
                              (artifact) =>
                                artifact.id === adoptionArtifactId &&
                                String(artifact.version) === nextVersion.trim(),
                            )
                          ) {
                            setAdoptionArtifactId("");
                          }
                          clearAdoptionProposal();
                        }}
                      />
                    </label>
                    {adoptionArtifactVersion.length > 0 &&
                      adoptionSearchState !== "loading" &&
                      !adoptionSelectedArtifact && (
                        <p className="adoption-error" role="alert">
                          {adoptionArtifactVersionValid
                            ? t("adoption.pickerArtifactUnavailable")
                            : t("adoption.pickerVersionInvalid")}
                        </p>
                      )}
                    <label className="adoption-field">
                      <span>{t("adoption.pickerTargetLabel")}</span>
                      <select
                        value={adoptionTargetNote ? adoptionTargetNoteId : ""}
                        disabled={
                          adoptionConfirmPending ||
                          !canEditWorkspace ||
                          adoptionTargetNotes.length === 0
                        }
                        data-adoption-target="true"
                        onChange={(event) => {
                          setAdoptionTargetNoteId(event.target.value);
                          clearAdoptionProposal();
                        }}
                      >
                        <option value="">{t("adoption.pickerSelectTarget")}</option>
                        {adoptionTargetNotes.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title} · v{item.rev}
                          </option>
                        ))}
                      </select>
                    </label>
                    {adoptionTargetNotes.length === 0 && (
                      <p className="adoption-muted">{t("adoption.pickerNoTargets")}</p>
                    )}
                    <label className="adoption-field">
                      <span>{t("adoption.pickerModeLabel")}</span>
                      <select
                        value={adoptionMode}
                        disabled={adoptionConfirmPending || !canEditWorkspace}
                        data-adoption-mode="true"
                        onChange={(event) => {
                          const next: AdoptionPreviewMode =
                            event.target.value === "replace_body" ? "replace_body" : "append";
                          setAdoptionMode(next);
                          clearAdoptionProposal();
                        }}
                      >
                        <option value="append">{t("adoption.modeAppend")}</option>
                        <option value="replace_body">{t("adoption.modeReplaceBody")}</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn line"
                      disabled={
                        !adoptionPreviewCanLoad || adoptionPreviewBusy || adoptionConfirmPending
                      }
                      data-adoption-load-preview="true"
                      onClick={() => void loadAdoptionPreview()}
                    >
                      {adoptionPreviewBusy
                        ? t("adoption.pickerPreviewPending")
                        : t("adoption.pickerPreviewButton")}
                    </button>
                    {adoptionPreviewError && (
                      <p className="adoption-error" role="alert" data-adoption-preview-error="true">
                        {adoptionPreviewError}
                      </p>
                    )}
                    <p className="adoption-muted">{t("adoption.pickerPermissionNote")}</p>
                  </>
                )}
              </div>
            </KnowledgeSection>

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
                  // Explicit consent: return to the invite card after sign-in.
                  setActiveShareToken(pendingInviteToken);
                  setPendingInviteToken(null);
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
        readOnly={!canEditNote}
        aria-readonly={!canEditNote}
        spellCheck={false}
        value={raw.replace(/\r\n?/g, "\n")}
        onChange={(event) => {
          if (!canEditNoteRef.current) return;
          setRaw(MD.applyLf(raw, event.target.value));
        }}
      />
    </div>
  );
  function pageHeading() {
    if (!note) return null;
    const hasCover = Boolean(note.cover);
    return (
      <header className={"page-heading" + (hasCover ? " has-cover" : "")}>
        {note.icon &&
          (canEditNote ? (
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
          ) : (
            <span className={"page-hero-icon" + (hasCover ? " over-cover" : "")}>
              <ContentIcon value={note.icon} />
            </span>
          ))}
        <div className="page-hover-controls">
          {canEditNote && !note.icon && (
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
          {canEditNote && !hasCover && (
            <button
              type="button"
              className="notion-ghost-btn"
              onClick={() => openPageCoverPicker()}
            >
              <Icon name="image" /> {t("notion.addCover")}
            </button>
          )}
          {canEditNote && notes.length > 0 && (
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
          {pluginTemplates && canEditNote && (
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
          aria-readonly={!canEditNote}
          readOnly={!canEditNote}
          placeholder={t("editor.untitledPlaceholder")}
          value={note.title}
          onChange={(e) => {
            if (!canEditNoteRef.current) return;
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
        {note?.id && workspaceId && (
          <NotePropertiesStrip
            key={`${workspaceId}:${note.id}:${clearEpochNum}`}
            propertiesClient={propertiesClient}
            collectionsClient={collectionsClient}
            noteId={note.id}
            workspaceId={workspaceId}
            clearEpoch={clearEpochNum}
            canEdit={canEditNote}
            canEditWorkspace={canEditWorkspace}
            collections={collections}
            collectionsHasMore={collectionCursor !== null}
            onLoadMoreCollections={() => {
              if (collectionCursor) void loadCollections(collectionCursor);
            }}
            refreshKey={collections.map((c) => `${c.id}:${c.rev}:${c.content_rev}`).join(",")}
            onOpenCollection={(collectionId) => void safe(() => openCollection(collectionId))()}
            onNotify={notify}
            onRefreshCollections={() => loadCollections()}
          />
        )}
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
            className={"rail-btn" + (view === "collection" ? " active" : "")}
            title={t("agent.railCollections")}
            aria-label={t("agent.railCollections")}
            onClick={() => {
              if (collections.length > 0) void safe(() => openCollection(collections[0].id))();
              else if (canEditWorkspace) setCreateCollectionOpen(true);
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
              {sessionTabs.open.length > 0 && (
                <div className="doc-tabs" role="tablist" aria-label={t("topbar.pagePathLabel")}>
                  {sessionTabs.open.map((tabItem) => {
                    const isActive = view === "doc" && note?.id === tabItem.id;
                    const liveSummary =
                      visibleNotes.get(tabItem.id) ??
                      sharedNotes.find((item) => item.id === tabItem.id);
                    const liveDetail = note?.id === tabItem.id ? note : null;
                    const label = liveSummary?.title ?? liveDetail?.title ?? "";
                    const icon = liveSummary?.icon ?? liveDetail?.icon;
                    if (!label) return null;
                    return (
                      <div key={tabItem.id} className="doc-tab-wrap">
                        <ContextMenu.Root>
                          <ContextMenu.Trigger asChild>
                            <div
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
                              {tabItem.pinned && (
                                <span className="doc-tab-pin" aria-label={t("tabs.pin")}>
                                  <Icon name="pin" />
                                </span>
                              )}
                              {icon ? (
                                <span className="page-emoji" aria-hidden="true">
                                  <ContentIcon value={icon} />
                                </span>
                              ) : (
                                <Icon name="note" />
                              )}
                              <span className="doc-tab-title">{label}</span>
                              {isActive && dirty && (
                                <span className="doc-tab-dirty" aria-hidden="true" />
                              )}
                            </div>
                          </ContextMenu.Trigger>
                          <ContextMenu.Portal>
                            <ContextMenu.Content className="pop">
                              <ContextMenu.Item
                                className="it"
                                onSelect={() => toggleTabPin(tabItem.id)}
                              >
                                <Icon name="pin" />{" "}
                                {tabItem.pinned ? t("tabs.unpin") : t("tabs.pin")}
                              </ContextMenu.Item>
                              <ContextMenu.Item
                                className="it"
                                onSelect={() => void safe(() => closeOtherTabs(tabItem.id))()}
                              >
                                <Icon name="x" /> {t("tabs.closeOthers")}
                              </ContextMenu.Item>
                              <ContextMenu.Item
                                className="it"
                                disabled={sessionTabs.closed.length === 0}
                                onSelect={() => void reopenClosedTab()}
                              >
                                <Icon name="undo" /> {t("tabs.reopen")}
                              </ContextMenu.Item>
                            </ContextMenu.Content>
                          </ContextMenu.Portal>
                        </ContextMenu.Root>
                        {!tabItem.pinned && (
                          <button
                            type="button"
                            className="doc-tab-close"
                            aria-label={t("agent.closeTab")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void safe(() => closeOpenTab(tabItem.id))();
                            }}
                          >
                            <Icon name="x" />
                          </button>
                        )}
                        <Menu.Root>
                          <Menu.Trigger
                            className="doc-tab-close doc-tab-more"
                            aria-label={t("tabs.menuLabel")}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Icon name="more" />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Content className="pop" align="end">
                              <Menu.Item className="it" onSelect={() => toggleTabPin(tabItem.id)}>
                                <Icon name="pin" />{" "}
                                {tabItem.pinned ? t("tabs.unpin") : t("tabs.pin")}
                              </Menu.Item>
                              <Menu.Item
                                className="it"
                                onSelect={() => void safe(() => closeOtherTabs(tabItem.id))()}
                              >
                                <Icon name="x" /> {t("tabs.closeOthers")}
                              </Menu.Item>
                              <Menu.Item
                                className="it"
                                disabled={sessionTabs.closed.length === 0}
                                onSelect={() => void reopenClosedTab()}
                              >
                                <Icon name="undo" /> {t("tabs.reopen")}
                              </Menu.Item>
                            </Menu.Content>
                          </Menu.Portal>
                        </Menu.Root>
                      </div>
                    );
                  })}
                  {workspaceMember &&
                    renderNewPageMenu("tab", {
                      label: t("agent.newTab"),
                      primaryLabel: t("noteTemplates.splitLabel"),
                    })}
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
                  disabled={!note || saving || !canEditNote}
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
                {compactSettings ? (
                  <Button
                    className="access-state"
                    data-tone={shareScope.summary.tone}
                    icon={
                      shareScope.summary.tone === "public"
                        ? "remote"
                        : shareScope.summary.tone === "invite"
                          ? "link"
                          : shareScope.summary.tone === "restricted"
                            ? "lock"
                            : "links"
                    }
                    label={t(shareScope.summary.labelKey)}
                    onClick={() => openShareModal(note?.id ? "note" : "workspace", "share")}
                  >
                    <span className="access-label">{t(shareScope.summary.labelKey)}</span>
                  </Button>
                ) : (
                  <Menu.Root
                    onOpenChange={(open) => {
                      if (open) shareScope.refresh();
                    }}
                  >
                    <Menu.Trigger asChild>
                      <button
                        type="button"
                        className="btn access-state"
                        data-tone={shareScope.summary.tone}
                        aria-label={t(shareScope.summary.labelKey)}
                        title={t(shareScope.summary.labelKey)}
                      >
                        <Icon
                          name={
                            shareScope.summary.tone === "public"
                              ? "remote"
                              : shareScope.summary.tone === "invite"
                                ? "link"
                                : shareScope.summary.tone === "restricted"
                                  ? "lock"
                                  : "links"
                          }
                        />
                        <span className="access-label">{t(shareScope.summary.labelKey)}</span>
                      </button>
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Content className="pop share-scope-menu" sideOffset={6} align="end">
                        <div className="share-scope-head">
                          <b>{t(shareScope.summary.labelKey)}</b>
                          {shareScope.summary.kind === "nonAdmin" && (
                            <span>{t("shareClarity.ownerOnlyPublishHint")}</span>
                          )}
                          {shareScope.summary.kind === "unavailable" && (
                            <span>{t("shareClarity.unknownRetry")}</span>
                          )}
                          {shareScope.summary.kind === "ownerReady" && (
                            <div className="share-scope-pills">
                              {shareScope.summary.pagePublicActive && (
                                <span className="share-scope-chip public">
                                  {t("shareClarity.pagePublicActive")}
                                </span>
                              )}
                              {shareScope.summary.workspacePublicActive && (
                                <span className="share-scope-chip public">
                                  {t("shareClarity.workspacePublicActive")}
                                </span>
                              )}
                              {shareScope.summary.pageInviteActive && (
                                <span className="share-scope-chip invite">
                                  {t("shareClarity.pageInviteActive")}
                                </span>
                              )}
                              {shareScope.summary.workspaceInviteActive && (
                                <span className="share-scope-chip invite">
                                  {t("shareClarity.workspaceInviteActive")}
                                </span>
                              )}
                              {shareScope.summary.hasDirectShares && (
                                <span className="share-scope-chip">
                                  {t("shareClarity.summaryDirectShares")}
                                </span>
                              )}
                              {shareScope.summary.restricted && (
                                <span className="share-scope-chip">
                                  {t("shareClarity.summaryRestricted")}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <Menu.Item
                          className="it"
                          onSelect={() => void safe(() => copyPageDeepLink(note?.id))()}
                        >
                          <Icon name="link" /> {t("shareClarity.copyInternal")}
                        </Menu.Item>
                        {shareScope.summary.kind === "unavailable" && (
                          <Menu.Item className="it" onSelect={() => shareScope.refresh()}>
                            <Icon name="redo" /> {t("shareClarity.retry")}
                          </Menu.Item>
                        )}
                        <hr />
                        <Menu.Item
                          className="it"
                          onSelect={() => openShareModal(note?.id ? "note" : "workspace", "share")}
                        >
                          <Icon name="account" /> {t("shareClarity.manageInvites")}
                        </Menu.Item>
                        <Menu.Item
                          className="it"
                          onSelect={() =>
                            openShareModal(note?.id ? "note" : "workspace", "publish")
                          }
                        >
                          <Icon name="remote" /> {t("shareClarity.managePublish")}
                        </Menu.Item>
                      </Menu.Content>
                    </Menu.Portal>
                  </Menu.Root>
                )}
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
                <button
                  type="button"
                  className="btn icon"
                  aria-label={t("topbar.pageMenuLabel")}
                  onClick={(e) => openPageActions("header", note, e.currentTarget)}
                >
                  <Icon name="more" />
                </button>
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
              ) : view === "collection" && activeCollection ? (
                <CollectionWorkspace
                  key={`${workspaceId ?? ""}:${activeCollection.id}`}
                  collectionsClient={collectionsClient}
                  propertiesClient={propertiesClient}
                  coversClient={coversClient}
                  collection={activeCollection}
                  canEdit={canEditWorkspace}
                  workspaceId={workspaceId ?? ""}
                  clearEpoch={clearEpochNum}
                  lang={lang === "en" ? "en" : "ko"}
                  initialViewId={collectionEntryView.viewId ?? null}
                  initialQuery={collectionEntryView.q ?? ""}
                  onCollectionUpdated={updateCollectionState}
                  onCollectionRevisions={(rev, contentRev) =>
                    applyCollectionRevisions(activeCollection.id, rev, contentRev)
                  }
                  onReloadCollection={reloadActiveCollection}
                  onDeleteCollection={removeCollection}
                  onOpenDocumentNote={async (noteId) => {
                    await openNote(noteId);
                  }}
                  onRefreshNotes={refreshNotes}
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
                    {workspaceMember &&
                      renderNewPageMenu("button", {
                        label: t("sidebar.newPage"),
                        primaryClassName: "btn pri",
                      })}
                  </div>
                </div>
              ) : (
                <div className="scroll">
                  <PageCoverBanner
                    cover={note.cover}
                    canEdit={canEditNote}
                    resolved={matchingPageCover}
                    onOpenPicker={canEditNote ? openPageCoverPicker : undefined}
                    onRemoveCover={
                      canEditNote
                        ? () => {
                            void safe(() => updateMeta({ cover: "" }))();
                          }
                        : undefined
                    }
                  />
                  <div
                    className="page"
                    data-font={pageFont}
                    data-small-text={smallText ? "true" : undefined}
                    data-full-width={fullWidth ? "true" : undefined}
                  >
                    {pageHeading()}
                    {continuous && headingFocus && (
                      <nav
                        className="heading-focus-bar"
                        data-heading-focus-bar="true"
                        aria-label={t("headings.focusBarLabel")}
                      >
                        <button
                          type="button"
                          className="heading-focus-back"
                          onClick={exitHeadingFocus}
                        >
                          {t("headings.exitFocus")}
                        </button>
                        <ol className="heading-focus-trail">
                          {headingFocus.breadcrumb.map((entry, index) => {
                            const last = index === headingFocus.breadcrumb.length - 1;
                            const label = MD.plain(raw.slice(entry.startOffset, entry.endOffset));
                            return (
                              <li
                                key={`${entry.id}:${index}`}
                                aria-current={last ? "true" : undefined}
                              >
                                {last ? (
                                  <span className="heading-focus-current">{label}</span>
                                ) : (
                                  <button
                                    type="button"
                                    className="heading-focus-crumb"
                                    onClick={() => enterHeadingFocus(entry.id)}
                                  >
                                    {label}
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ol>
                      </nav>
                    )}
                    {canEditWorkspace && (mode === "block" || mode === "source") && (
                      <VoiceDictation
                        key={`${workspaceId ?? ""}:${note.id ?? "new"}`}
                        api={api}
                        noteId={note.id}
                        workspaceId={workspaceId}
                        disabled={voiceDisabled}
                        disabledReason={voiceDisabledReason}
                        refreshToken={voiceSettingsVersion}
                        contextEpoch={contextEpoch.current}
                        invalidationToken={voiceInvalidationToken}
                        navigationPending={voiceNavigationPending}
                        onInsert={insertVoiceText}
                        onNotify={notify}
                        principalId={user?.id ?? null}
                        meetingAccessDenied={!canEditNote || voiceIsShared || conflict}
                        editorRevision={note.rev}
                        editorDirty={dirty || conflict}
                        editorComposing={composing}
                        onMeetingAdopted={refreshAfterMeetingAdoption}
                      />
                    )}
                    {mode === "source" ? (
                      sourceEditor
                    ) : continuous ? (
                      <ContinuousBlocks
                        key={`${note.id || "new"}:${canEditNote ? "edit" : "read"}`}
                        documentKey={note.id || "new"}
                        raw={raw}
                        setRaw={setRaw}
                        api={api}
                        readOnly={!canEditNote}
                        notes={notes}
                        notesRequestGenerationRef={notesRequestGenerationRef}
                        notesAppliedGeneration={notesAppliedGeneration}
                        onSection={setSection}
                        headingOutline={headingOutline}
                        headingFolded={headingFoldSet}
                        headingFocus={headingFocus}
                        onToggleHeadingFold={toggleHeadingFold}
                        sectionLinkSource={sectionLinkSource}
                      />
                    ) : (
                      <RowBlocks
                        key={`${note.id || "new"}:${canEditNote ? "edit" : "read"}`}
                        documentKey={note.id || "new"}
                        raw={raw}
                        setRaw={setRaw}
                        api={api}
                        readOnly={!canEditNote}
                        notes={notes}
                        notesRequestGenerationRef={notesRequestGenerationRef}
                        notesAppliedGeneration={notesAppliedGeneration}
                        onSection={setSection}
                        sectionLinkSource={sectionLinkSource}
                      />
                    )}
                    <SubpageStrip
                      childrenNotes={childNotes}
                      canEdit={canEditNote}
                      onOpen={safe(openNote)}
                      onAddSubpage={() => note.id && createSubpage(note.id)}
                    />
                    <AwarenessOverlay
                      status={awareness.status}
                      participants={awareness.participants}
                      labels={awarenessPresenceLabels}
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
        onCloseFocus={() => {
          if (pendingToc.current) return focusTocSelection();
          if (drawerSettingsHandoffRef.current) {
            drawerSettingsHandoffRef.current = false;
            return true;
          }
          return false;
        }}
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
        open={recentAllOpen}
        onOpenChange={setRecentAllOpen}
        title={t("navigation.recent")}
        className="dlg share-dlg"
      >
        <div className="share-panel">
          <header className="share-modal-head">
            <h2>{t("navigation.recent")}</h2>
            <button
              type="button"
              className="btn icon"
              aria-label={t("common.close")}
              onClick={() => setRecentAllOpen(false)}
            >
              <Icon name="x" />
            </button>
          </header>
          <ul className="share-list">
            {recentNotes.map((n) => (
              <li key={n.id} className="share-row">
                <button
                  type="button"
                  className="pinned-page"
                  onClick={() => {
                    setRecentAllOpen(false);
                    void safe(() => openNote(n.id))();
                  }}
                >
                  {n.icon ? <ContentIcon value={n.icon} /> : <Icon name="clock" />}
                  <span>{n.title}</span>
                </button>
              </li>
            ))}
            {recentNotes.length === 0 && (
              <li className="share-empty-line">{t("navigation.recentEmpty")}</li>
            )}
          </ul>
        </div>
      </Modal>
      <Modal
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) {
            setSettingsSearchQuery("");
            setPendingSettingJump(null);
          }
        }}
        onEscapeKeyDown={(e) => {
          if (settingsSearchComposing) {
            e.preventDefault();
            return;
          }
          if (settingsSearchQuery.trim()) {
            e.preventDefault();
            setSettingsSearchQuery("");
          }
        }}
        onCloseFocus={() => {
          if (designFocusRef.current) {
            designFocusRef.current = false;
            accountReturnRef.current = null;
            const heading = document.querySelector<HTMLElement>(".ds h1");
            if (heading) {
              heading.focus({ preventScroll: true });
            } else {
              requestAnimationFrame(() =>
                document.querySelector<HTMLElement>(".ds h1")?.focus({ preventScroll: true }),
              );
            }
            return true;
          }
          if (shareOpenRef.current) {
            accountReturnRef.current = null;
            return true;
          }
          const target = accountReturnRef.current;
          accountReturnRef.current = null;
          if (target && target.isConnected && target.getClientRects().length > 0) {
            target.focus();
            return true;
          }
          return false;
        }}
        title={t("settings.modalTitle")}
        className="dlg settings-dlg"
      >
        <Tabs.Root
          className="settings-layout"
          orientation={compactSettings ? "horizontal" : "vertical"}
          value={settingsTab}
          onValueChange={(v) => {
            setPendingSettingJump(null);
            setSettingsTab(v as SettingsTab);
          }}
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
            <SettingsSearch
              query={settingsSearchQuery}
              onQueryChange={setSettingsSearchQuery}
              capabilities={settingsCapabilities}
              onCompositionChange={setSettingsSearchComposing}
              onSelect={(entry: SettingEntry) => {
                setSettingsSearchQuery("");
                const serial = ++settingJumpSerial.current;
                setSettingsTab(entry.tab);
                if (entry.nestedTab) {
                  setPeopleSubTabReq({ tab: entry.nestedTab, serial });
                }
                setPendingSettingJump({
                  id: entry.id,
                  tab: entry.tab,
                  nestedTab: entry.nestedTab,
                  serial,
                });
              }}
            />
            <Tabs.List
              className="settings-tabs"
              aria-label={t("settings.tabsLabel")}
              hidden={settingsSearchQuery.trim().length > 0}
            >
              <span className="settings-group">{t("common.account")}</span>
              <Tabs.Trigger value="general">
                <Icon name="account" />
                {t("settings.tabPreferences")}
              </Tabs.Trigger>
              <span className="settings-group">{t("settings.groupWorkspace")}</span>
              <Tabs.Trigger value="workspace">
                <Icon name="gear" />
                {t("settings.tabGeneral")}
              </Tabs.Trigger>
              <Tabs.Trigger value="members">
                <Icon name="mention" />
                {t("settings.tabPeople")}
              </Tabs.Trigger>
              <span className="settings-group">{t("settings.groupFeatures")}</span>
              <Tabs.Trigger value="agent">
                <Icon name="spark" />
                {t("settings.tabAgent")}
              </Tabs.Trigger>
              {settingsCapabilities.owner && (
                <>
                  <Tabs.Trigger value="embedding">
                    <Icon name="remote" />
                    {t("settings.tabEmbedding")}
                  </Tabs.Trigger>
                  <Tabs.Trigger value="voice">
                    <Icon name="source" />
                    {t("settings.tabVoice")}
                  </Tabs.Trigger>
                </>
              )}
              <Tabs.Trigger value="organization">
                <Icon name="auto" />
                {t("settings.tabOrganization")}
              </Tabs.Trigger>
              <Tabs.Trigger value="mcp">
                <Icon name="plugin" />
                {t("settings.tabMcp")}
              </Tabs.Trigger>
              {user?.is_admin && (
                <>
                  <span className="settings-group">{t("settings.groupAdmin")}</span>
                  <Tabs.Trigger value="admin">
                    <Icon name="lock" />
                    {t("settings.tabAdmin")}
                  </Tabs.Trigger>
                </>
              )}
            </Tabs.List>
          </aside>
          <div className="settings-detail">
            <header>
              <h2>
                {
                  {
                    general: t("settings.tabPreferences"),
                    workspace: t("settings.headWorkspace"),
                    members: t("settings.tabPeople"),
                    organization: t("settings.tabOrganization"),
                    agent: t("settings.tabAgent"),
                    embedding: t("settings.tabEmbedding"),
                    voice: t("settings.tabVoice"),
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
                <div className="lang-seg" data-setting-id="general.language" tabIndex={-1}>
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
                <div className="settings-inline-actions">
                  <div className="lang-seg" data-setting-id="general.theme" tabIndex={-1}>
                    <Segment
                      value={theme}
                      onChange={(value) => setTheme(value as "light" | "dark")}
                      label={t("settings.appearanceHeading")}
                      items={[
                        ["light", t("theme.light")],
                        ["dark", t("theme.dark")],
                      ]}
                    />
                  </div>
                  <Button
                    type="button"
                    className="line"
                    icon="palette"
                    data-setting-id="general.designSystem"
                    onClick={openDesign}
                  >
                    {t("sidebar.designSystem")}
                  </Button>
                </div>
              </div>
              <AwarenessSettingsSection
                api={api}
                onNotify={notify}
                settings={awarenessSettings.settings}
                loading={!awarenessSettings.loaded && !awarenessSettings.failed}
                onBeginSave={awarenessSettings.beginSave}
                onSaved={awarenessSettings.applySaved}
                onReconcile={awarenessSettings.reconcile}
              />
            </Tabs.Content>

            <Tabs.Content value="workspace" className="settings-tab-body">
              <WorkspaceGeneralSection
                api={api}
                workspace={activeWorkspace}
                workspaces={workspaces}
                isOwner={workspaceRole === "owner"}
                navigationSlot={
                  <NavigationSettingsSection
                    status={nav.status}
                    prefs={nav.prefs}
                    notes={notes}
                    onReorder={(id, delta) => nav.reorderSection(id, delta)}
                    onToggleHidden={(id, hidden) => nav.setSectionHidden(id, hidden)}
                    onToggleCollapsed={(id, collapsed) => nav.setSectionCollapsed(id, collapsed)}
                    onRestoreDefaults={() => nav.restoreLayoutDefaults()}
                    onToggleRecent={(enabled) => nav.setRecentEnabled(enabled)}
                    onClearRecent={() =>
                      nav.clearRecent((ok) =>
                        notify(ok ? t("navigation.clearedToast") : t("navigation.saveFailed")),
                      )
                    }
                    onSetLanding={(nid) =>
                      nav.setLanding(nid, (ok) => {
                        if (!ok) notify(t("navigation.saveFailed"));
                      })
                    }
                    onRetry={() => void nav.retry()}
                  />
                }
                onRenamed={(next) =>
                  setWorkspaces((prev) =>
                    prev.map((ws) => (ws.id === next.id ? { ...ws, name: next.name } : ws)),
                  )
                }
                onSwitch={(id) => void safe(() => switchWorkspace(id))()}
                onCreate={createNewWorkspace}
                onImport={() => document.getElementById("file")?.click()}
                onNotify={notify}
              />
            </Tabs.Content>

            <Tabs.Content value="members" className="settings-tab-body">
              <WorkspaceScopeBadge name={activeWorkspaceName} />
              <WorkspacePeopleSection
                key={workspaceId}
                api={api}
                isOwner={workspaceRole === "owner"}
                currentUserId={user?.id ?? null}
                requestedSubTab={peopleSubTabReq}
                onInvite={() => {
                  setSettingsOpen(false);
                  openShareModal("workspace");
                }}
                onNotify={notify}
              />
            </Tabs.Content>

            <Tabs.Content value="organization" className="settings-tab-body">
              <WorkspaceScopeBadge name={activeWorkspaceName} />
              <div className="set">
                <Icon name="device" />
                <div>
                  <b>{t("settings.localTitle")}</b>
                  <p>{t("settings.localDescription")}</p>
                </div>
                <Switch.Root
                  className="switch"
                  data-setting-id="organization.local"
                  checked={policy.enabled}
                  disabled={!settingsCapabilities.legacy}
                  aria-label={t("settings.localTitle")}
                  onCheckedChange={safe(async (enabled: boolean) => {
                    if (!settingsCapabilities.legacy) return;
                    await toggleLocal(enabled);
                  })}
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
                  data-setting-id="organization.jev"
                  checked={!!jev?.enabled}
                  aria-label={t("settings.jevTitle")}
                  disabled={!settingsCapabilities.legacy || !jev?.configured}
                  onCheckedChange={safe(async (enabled: boolean) => {
                    if (!settingsCapabilities.legacy || !jev) return;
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
                  data-setting-id="organization.egress"
                  checked={!!jev?.sources?.find((s) => s.source_id === "local-wiki")?.enabled}
                  disabled={!settingsCapabilities.legacy || !jev?.enabled || !jev?.configured}
                  aria-label={t("settings.privateEgressTitle")}
                  onCheckedChange={safe(async (enabled) => {
                    if (!settingsCapabilities.legacy) return;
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
                            <Button
                              disabled={!settingsCapabilities.manualWritable}
                              onClick={safe(() => {
                                if (!settingsCapabilities.manualWritable) return;
                                return undoDerived(kind, value);
                              })}
                            >
                              {t("settings.undoDerived")}
                            </Button>
                            <Button
                              disabled={!settingsCapabilities.manualWritable}
                              onClick={safe(() => {
                                if (!settingsCapabilities.manualWritable) return;
                                return override(kind, value);
                              })}
                            >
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
                        <Button
                          disabled={!settingsCapabilities.manualWritable}
                          onClick={safe(() => {
                            if (!settingsCapabilities.manualWritable) return;
                            return undoDerived("related", r.target);
                          })}
                        >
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
                    if (!settingsCapabilities.manualWritable) return;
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
                      data-setting-id="organization.manual"
                      aria-label={t("settings.manualTagsAriaLabel")}
                      value={manualTags}
                      disabled={!settingsCapabilities.manualWritable}
                      onChange={(e) => setManualTags(e.target.value)}
                    />
                  </label>
                  <label>
                    {t("settings.manualCategoriesLabel")}
                    <input
                      className="field"
                      aria-label={t("settings.manualCategoriesAriaLabel")}
                      value={manualCategory}
                      disabled={!settingsCapabilities.manualWritable}
                      onChange={(e) => setManualCategory(e.target.value)}
                    />
                  </label>
                  <Button
                    className="line"
                    type="submit"
                    disabled={!settingsCapabilities.manualWritable}
                  >
                    {t("settings.saveManual")}
                  </Button>
                </form>
              )}
              <Button
                className="line"
                data-setting-id="organization.reindex"
                disabled={!settingsCapabilities.edit}
                onClick={safe(async () => {
                  if (!settingsCapabilities.edit) return;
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
                key={`${user?.id ?? "anon"}:${workspaceId ?? "none"}`}
                onSaved={() => setAgentSettingsVersion((v) => v + 1)}
                api={api}
                isMember={Boolean(workspaceId && workspaceRole)}
                onNotify={notify}
              />
            </Tabs.Content>

            <Tabs.Content value="embedding" className="settings-tab-body">
              <WorkspaceScopeBadge name={activeWorkspaceName} />
              <EmbeddingSettingsSection
                key={workspaceId ?? "none"}
                api={api}
                isOwner={settingsCapabilities.owner}
                onNotify={notify}
              />
            </Tabs.Content>

            <Tabs.Content value="voice" className="settings-tab-body">
              <WorkspaceScopeBadge name={activeWorkspaceName} />
              <VoiceSettingsSection
                key={workspaceId ?? "none"}
                api={api}
                isOwner={settingsCapabilities.owner}
                onNotify={notify}
                onSaved={() => setVoiceSettingsVersion((v) => v + 1)}
              />
            </Tabs.Content>

            <Tabs.Content value="mcp" className="settings-tab-body">
              <WorkspaceScopeBadge name={activeWorkspaceName} />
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
      <PageActionsDialog
        open={Boolean(
          actionsTarget &&
            actionsTarget.epoch === contextEpoch.current &&
            actionsTarget.workspaceId === workspaceId &&
            actionsTarget.workspaceRole === workspaceRole &&
            actionsTarget.sessionId === (user?.id ?? ""),
        )}
        surface={actionsTarget?.surface ?? "header"}
        targetTitle={actionsTarget?.title ?? ""}
        targetKind={actionsTarget?.targetKind ?? "none"}
        updatedAt={actionsTarget?.updated ?? null}
        wordCount={
          actionsTarget &&
          (actionsTarget.targetKind === "draft" ||
            (actionsTarget.noteId && note?.id === actionsTarget.noteId))
            ? countMarkdownStats(raw).words
            : null
        }
        isCurrent={Boolean(
          actionsTarget &&
            (actionsTarget.targetKind === "draft" ||
              (actionsTarget.noteId && note?.id === actionsTarget.noteId)),
        )}
        actions={
          actionsTarget
            ? resolvePageActions(
                buildActionContext(
                  actionsTarget,
                  actionsTarget.targetKind === "saved"
                    ? actionsPerms.key === actionsKey
                      ? actionsPerms.state
                      : "loading"
                    : "ready",
                  actionsPerms.key === actionsKey ? actionsPerms.perms : null,
                ),
                actionsTarget.surface,
              )
            : []
        }
        permissionsState={
          actionsTarget?.targetKind === "saved"
            ? actionsPerms.key === actionsKey
              ? actionsPerms.state
              : "loading"
            : "ready"
        }
        onRetryPermissions={() => setActionsPermTick((tick) => tick + 1)}
        showStyles={actionsTarget?.surface === "header"}
        pageFont={pageFont}
        onChangeFont={setPageFont}
        smallText={smallText}
        onChangeSmallText={setSmallText}
        fullWidth={fullWidth}
        onChangeFullWidth={setFullWidth}
        continuous={continuous}
        onChangeContinuous={changeContinuous}
        sourceMode={mode === "source"}
        onChangeSource={(next) => changeMode(next ? "source" : "block")}
        moveShortcutVisible={moveShortcutSupported}
        initialFocusId={actionsTarget?.initialFocusId ?? null}
        onSelect={(actionId) => {
          if (actionsTarget) dispatchPageAction(actionId, actionsTarget);
        }}
        onClose={() => setActionsTarget(null)}
        returnFocusRef={actionsReturnFocusRef}
      />
      <Modal
        open={trashOpen}
        onOpenChange={setTrashOpen}
        title={t("trash.title")}
        className="dlg share-dlg trash-dlg"
      >
        <TrashPanel
          key={workspaceId}
          api={api}
          isOwner={workspaceRole === "owner"}
          onClose={() => setTrashOpen(false)}
          onRestored={(result, title) => {
            setTrashOpen(false);
            setShareRefreshKey((k) => k + 1);
            void safe(refresh)();
            notify(
              result.moved_to_root
                ? t("trash.restoredToRootToast", { title })
                : t("trash.restoredToast", { title }),
              { label: t("trash.openRestored"), run: () => void safe(() => openNote(result.id))() },
            );
          }}
        />
      </Modal>
      <Modal
        open={Boolean(
          historyTarget &&
            workspaceRole === "owner" &&
            historyTarget.workspaceId === workspaceId &&
            historyTarget.noteId === note?.id &&
            historyTarget.rev === note?.rev &&
            historyTarget.epoch === contextEpoch.current,
        )}
        onOpenChange={(open) => {
          if (!open) closeVersionHistory();
        }}
        title={t("history.title")}
        className="dlg version-dlg"
      >
        {historyTarget &&
          workspaceRole === "owner" &&
          historyTarget.workspaceId === workspaceId &&
          historyTarget.noteId === note?.id &&
          historyTarget.rev === note?.rev &&
          historyTarget.epoch === contextEpoch.current && (
            <VersionHistoryPanel
              key={`${historyTarget.workspaceId}:${historyTarget.noteId}:${historyTarget.rev}`}
              api={api}
              snapshot={historyTarget}
              onClose={closeVersionHistory}
              onNotify={notify}
              onBeforeRestoreCheck={() => historyGuardMessage(historyTarget)}
              onAccessLost={(err) => {
                if (accessFailure(err)) {
                  clearContext();
                } else {
                  closeVersionHistory();
                }
              }}
              onReloadNote={async () => {
                clearHistoryUrl();
                await openNote(historyTarget.noteId, { fromHistory: true });
              }}
              onRestored={async (result, openEpoch) => {
                if (
                  openEpoch !== contextEpoch.current ||
                  historyTarget.workspaceId !== workspaceIdRef.current
                ) {
                  return;
                }
                const targetId = historyTarget.noteId;
                await refresh();
                if (openEpoch !== contextEpoch.current) return;
                const opened = await openNote(targetId, { fromHistory: true });
                if (!opened) throw new Error("reload_failed");
                setShareRefreshKey((k) => k + 1);
                closeVersionHistory();
                notify(
                  t("history.restoredToast", {
                    from: result.restored_from,
                    rev: result.rev,
                  }),
                );
              }}
            />
          )}
      </Modal>
      <Modal
        open={shareOpen}
        onOpenChange={setShareOpen}
        title={t("share.modalTitle")}
        className="dlg share-dlg"
      >
        <SharePanel
          key={`${workspaceId ?? ""}:${note?.id ?? "ws"}:${shareDefaultScope}:${shareInitialTab}`}
          api={api}
          note={note}
          workspaceId={workspaceId}
          defaultScope={shareDefaultScope}
          initialTab={shareInitialTab}
          workspaceRole={workspaceRole}
          onChanged={() => setShareRefreshKey((k) => k + 1)}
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
        open={createCollectionOpen && canEditWorkspace}
        onOpenChange={(open) => setCreateCollectionOpen(open && canEditWorkspace)}
        title={t("collections.createModalTitle")}
      >
        <CreateCollectionPanel
          onCreate={createNewCollection}
          onClose={() => setCreateCollectionOpen(false)}
        />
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
      <CoverPicker
        open={pageCoverPickerOpen}
        onOpenChange={(next) => {
          setPageCoverPickerOpen(next);
        }}
        target={pageCoverTarget}
        lang={lang === "en" ? "en" : "ko"}
        currentCover={note?.cover ?? ""}
        coversClient={coversClient}
        onApply={(cover) => applyPageCover(cover)}
        onRemove={() => removePageCover()}
      />
      <TemplateManager
        open={templateManagerOpen && Boolean(csrf) && workspaceMember}
        onOpenChange={(next) => {
          setTemplateManagerOpen(next);
          if (!next) {
            setTemplateManagerInitialId(null);
          }
        }}
        client={noteTemplatesClient}
        propertiesClient={propertiesClient}
        collectionsClient={collectionsClient}
        api={api}
        notes={notes}
        workspaceKey={templateWorkspaceKey}
        canManage={canEditWorkspace}
        initialTemplateId={templateManagerInitialId}
        refreshToken={templateRefreshToken}
        onNotify={notify}
        onChanged={bumpTemplateRefresh}
        returnFocus={templateManagerReturnFocus}
      />
      <SaveTemplateDialog
        open={Boolean(saveTemplateDialog)}
        onOpenChange={(next) => {
          if (!next) setSaveTemplateDialog(null);
        }}
        draft={saveTemplateDialog?.draft ?? null}
        client={noteTemplatesClient}
        propertiesClient={propertiesClient}
        collectionsClient={collectionsClient}
        api={api}
        workspaceKey={templateWorkspaceKey}
        canManage={canEditWorkspace}
        seedCollections={saveTemplateDialog?.seedCollections}
        onSaved={() => bumpTemplateRefresh()}
        onNotify={notify}
        returnFocus={saveTemplateDialog?.returnFocus ?? null}
      />
      <TemplateTitleDialog
        open={Boolean(templateTitlePrompt)}
        onOpenChange={(next) => {
          if (!next && templateTitleBusy) return;
          if (!next) {
            setTemplateTitlePrompt(null);
            templateTitleAttempt.current = null;
            setTemplateTitleError(null);
            setTemplateTitleAmbiguous(false);
          }
        }}
        templateName={templateTitlePrompt?.detail.name ?? ""}
        pattern={templateTitlePrompt?.detail.title_pattern ?? ""}
        onApply={(title, timezone) => void submitTemplateTitle(title, timezone)}
        onRetry={() => {
          const attempt = templateTitleAttempt.current;
          const prompt = templateTitlePrompt;
          if (attempt && prompt) void submitTemplateTitleAttempt(prompt.detail, attempt);
        }}
        busy={templateTitleBusy}
        error={templateTitleError}
        ambiguous={templateTitleAmbiguous}
      />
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
            {toastAction && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  toastAction.run();
                  setToast("");
                  setToastAction(null);
                }}
              >
                {toastAction.label}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
